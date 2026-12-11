// db.js — sql.js 纯 JS SQLite 封装
// 对外导出与原 better-sqlite3 版本完全相同的函数签名，方便上层零改动。

const path = require('path');
const fs = require('fs');
const { officeName } = require('./offices');
// 账号归属/隔离策略（纯函数模块，不依赖 db，避免环）
const accountScope = require('./account_scope');
// 库文件的存储编解码（私有格式 STZDB1 + gzip，见 dbcodec.js）
const dbcodec = require('./dbcodec');
// battle_extra 的字典代号化（键名占 75% 体积，换成位置代号）
const bec = require('./battle_extra_codec');

// 【2026-12-10 存储迁移】统一存储根：只把数据搬到独立盘，程序仍留在原目录。
// CRM_STORAGE_DIR 只表示「数据放哪」，不带沙箱语义 —— 与 CRM_DB / CRM_ALLIANCE_DIR /
// CRM_USER_DIR（沙箱自测专用，设了会让 boot_cleanup 跳过启动清理）严格区分，不要混用。
// 未设置时全部回落到原来的 __dirname 相对路径，行为与迁移前完全一致。
const STORAGE_ROOT = process.env.CRM_STORAGE_DIR ? path.resolve(process.env.CRM_STORAGE_DIR) : null;
const DATA_DIR = STORAGE_ROOT ? path.join(STORAGE_ROOT, 'data') : path.join(__dirname, 'data');

// 默认还是本目录的 data.sqlite；CRM_DB 用来指一份沙箱库，验证功能时不碰真库。
const DB_PATH = process.env.CRM_DB ? path.resolve(process.env.CRM_DB)
                                   : (STORAGE_ROOT ? path.join(STORAGE_ROOT, 'data.sqlite')
                                                   : path.join(__dirname, 'data.sqlite'));

// ========== sql.js 初始化 ==========
let SQL = null;       // sql.js 的 SqlJsStatic（含 Database / Statement 等类）
let db = null;        // sql.js Database 实例
const rosterSnap = require('./roster_snap');
const initSqlJs = require('sql.js'); // sql.js CJS 入口本身就是 async initSqlJs 函数
const unionName = require('./union_name'); // 盟名归一化（无依赖，避免循环 require）

// ---------- 占位符转换：? -> $1, $2 ... ----------
// sql.js 用命名占位符 $name，而本项目一直用 ? 数组风格。
// 自动改写占位符 + 把数组转对象。
function isConvertedParams(params) {
  // 已经是「$1/$2 → 值」形态的参数对象（键全是 $数字）就不再套一层
  return params && !Array.isArray(params) && typeof params === 'object'
    && Object.keys(params).length > 0
    && Object.keys(params).every(k => /^\$\d+$/.test(k));
}

function convertPlaceholders(sql, params) {
  let i = 0;
  const newSql = sql.replace(/\?/g, () => {
    i++;
    return '$' + i;
  });
  const paramsObj = {};
  if (Array.isArray(params)) {
    params.forEach((v, idx) => { paramsObj['$' + (idx + 1)] = v; });
  } else if (params && typeof params === 'object') {
    Object.assign(paramsObj, params);
  }
  return { sql: newSql, paramsObj };
}

/** 把 run/get/all 的 rest 参数归一成「参数数组」，顺便认已经转换好的参数对象。 */
function normalizeParams(rest) {
  if (rest.length === 1 && isConvertedParams(rest[0])) {
    // 已经是 { $1: v, $2: v } 形态，直接用它的值，SQL 里也已是 $1/$2
    const values = Object.keys(rest[0]).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      .map(k => rest[0][k]);
    return { converted: rest[0], values, alreadyConverted: true };
  }
  const values = (rest.length === 1 && Array.isArray(rest[0])) ? rest[0] : rest;
  return { converted: null, values, alreadyConverted: false };
}

// ---------- 工具层 ----------

// 自动持久化：写操作后 200ms debounce 落盘
let persistTimer = null;
function writeDbFile(data) {
  // 先写临时文件再改名，避免进程被强杀时留下半截数据库
  // 【2026-12-01】落盘前统一压缩成私有格式（STZDB1+gzip）：139MB 的库实际只有 24MB，
  // 这块盘写 139MB 要 87~258 秒，压缩后直接降到十几秒。读侧由 dbcodec.decode 还原。
  const tmp = tmpNameFor(DB_PATH);
  fs.writeFileSync(tmp, dbcodec.encode(Buffer.from(data)));
  fs.renameSync(tmp, DB_PATH);
}

/* ===================== 全局串行写盘（2026-12-01） =====================
 * 事故：重启后 17 个盟库 + 主库同时 export+写盘，这块盘被并发写打成
 * 「单库 3~70 秒」，主库 60 秒，期间任何一个库的 tmp 文件还会被另一路
 * rename 抢走（ENOENT: rename ... .tmp -> .sqlite），HTTP 直接不可用。
 * 现在所有落盘（主库/盟库/个人库）排进同一条链：同一时刻只有一次写盘，
 * 其余排队。写盘仍是异步的（不阻塞事件循环），只是不再互相抢 IO。
 * tmp 名带 pid+序号，彻底消掉同名 rename 冲突。 */
let _writeChain = Promise.resolve();
let _writeSeq = 0;
function tmpNameFor(fp) { return fp + '.' + process.pid + '.' + (++_writeSeq) + '.tmp'; }
function enqueueDiskWrite(job) {
  const next = _writeChain.then(job, job);
  _writeChain = next.then(() => {}, () => {});
  return next;
}
// 【2026-11-22】原来是纯 debounce(200ms)：数据端高频写（pcap_session 每秒多次）时，
// 定时器被不断重置又不断触发，主库 8MB 被反复 export + 同步写盘，事件循环被堵死。
// 改成「首次写后 200ms 落盘，持续写入时最多每 2 秒落一次」：既保证单次操作尽快持久化，
// 又不会让高频写把 8MB 全库序列化刷成每秒多次。关键路径（备份/退出）仍显式调用 persist()。
let persistFirstAt = 0;
// 落盘改成异步：db.export() 仍是同步的（sql.js 只能这样，8MB 约 20~50ms），
// 但真正慢的是「把 8MB 写到磁盘」——原来用 writeFileSync，一旦磁盘/杀软拖慢，
// 事件循环会被整段堵死（日志里能看到「最后活动 (idle) 之后 37 秒没有任何 JS 执行」）。
// 现在写盘走线程池，卡住的只是一个 promise，HTTP/WS 照常处理。
let persistBusy = false, persistPending = false;
async function flushPersistAsync() {
  persistFirstAt = 0;
  if (persistBusy) { persistPending = true; return; }
  persistBusy = true;
  let exportMs = 0, total = 0;
  // 排进全局写盘链：17 个盟库 + 主库不再同时抢 IO
  await enqueueDiskWrite(async () => {
    const t0 = Date.now();
    let data = null;
    try { data = db.export(); } catch (_) { data = null; }
    exportMs = Date.now() - t0;
    try {
      if (data) {
        const tmp = tmpNameFor(DB_PATH);
        await fs.promises.writeFile(tmp, await dbcodec.encodeAsync(Buffer.from(data)));
        await fs.promises.rename(tmp, DB_PATH);
      }
    } catch (_) { /* ignore */ }
    total = Date.now() - t0;
  });
  if (total >= 1500) {
    console.warn('[db] 主库落盘耗时 ' + total + 'ms（export ' + exportMs + 'ms，写盘异步，未阻塞事件循环）');
  }
  persistBusy = false;
  if (persistPending) {
    persistPending = false;
    // 冷却 5 秒再落下一轮：这块盘一次写盘几十秒，连着落会把磁盘焊死
    const t = setTimeout(() => flushPersistAsync(), 5000);
    if (t.unref) t.unref();
  }
}
function schedulePersist() {
  const now = Date.now();
  if (!persistFirstAt) persistFirstAt = now;
  // 【2026-12-01】单次间隔 6s → 30s：这块盘写 42MB 主库要 60~87 秒，
  // 6 秒一次的节流形同虚设，等于让磁盘 100% 忙于落盘，HTTP 请求全在排队。
  if (now - persistFirstAt >= 30000) {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    flushPersistAsync();
    return;
  }
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => { persistTimer = null; flushPersistAsync(); }, 200);
}

// ========== 多库路由：主库 + 每同盟独立库 ==========
const { AsyncLocalStorage } = require('async_hooks');

// 当前请求所属同盟 ID，由 requireAuth 中间件用 allianceCtx.run({aid}, next) 注入。
// 同盟私有表的读写据此路由到对应同盟库，实现「每个同盟一个独立数据库」。
const allianceCtx = new AsyncLocalStorage();
exports.allianceCtx = allianceCtx;
// 【#72】团的上下级关系变了（新建/整体变更同盟）时，调用它清缓存，
// 否则「团 → 上级同盟」的库归属还停在旧值上。
exports.invalidateAidCache = invalidateAidCache;
exports.rootAidOf = rootAidOf;

// 属于某个具体同盟、必须存进该同盟独立库的数据表
const ALLIANCE_TABLES = new Set([
  'battle_city','battle_report','battle_report_ai','battle_report_other','battle_challenge',
  'attack_attendance','mainforce_result','leaderboard','lineup_recommendations',
  'march_speed','march_point','march_team_fp','player_info','player_team','sight_enemy',
  'build_status','monitor_state','baowu','team_user','team_user_day','team_status',
  'sandbox_tiles','sandbox_allies',
  // 【2026-11-28 全端审计】出兵指令（marchAction / sync push pcap_action）此前落主库，
  // 任何盟任何账号都能在沙盘上看到所有人的打地指令 —— 按归属路由进同盟库/个人库。
  'pcap_action',
  'alliance_members','alliance_tasks','alliance_contribution_config',
  'alert_log','alert_rules','alliance_applications','audit_log',
  'command_orders','command_reads','command_reports','command_responses','command_order_points',
  'data_visibility','forum_posts','member_files','member_focus','road_reports',
  'sandboxes','siege_daily_stats','siege_plan','siege_plan_item','forum_replies',
  'web_group_members','web_groups',
  'weekly_reports','wu_roll_log','wu_weekly_ledger',
  // v0.9.x 实时指挥 / 自定义上报模板（同盟私有库，跨盟完全隔离）
  'alliance_command_channel','alliance_command','alliance_command_receipt','alliance_command_audit',
  'alliance_report_templates','alliance_report_submissions',
  // v1-plus 增值能力：定时指令 / 分团 / 共享队伍 / 收藏（同盟私有，跨盟隔离）
  'alliance_command_schedule','alliance_command_group','alliance_shared_teams','alliance_team_favorites',
  // 频道模式（2026-11-09）：成员/消息/看板/审计/元数据，全部同盟私有
  'channel_member','channel_message','channel_board','channel_audit','channel_meta'
]);

const allianceConns = new Map();
// 同盟私有库存放目录。测试/沙箱可用 CRM_ALLIANCE_DIR 指到别处，
// 免得自测把生产库写坏（自测必须先设 CRM_DB，同理这里也必须能隔离）。
const ALLIANCE_DIR = process.env.CRM_ALLIANCE_DIR
  ? path.resolve(process.env.CRM_ALLIANCE_DIR)
  : (STORAGE_ROOT ? path.join(STORAGE_ROOT, 'alliance_data')
                  : path.join(__dirname, 'alliance_data'));

/* 【2026-11-28】库文件人类可读命名：
 *   同盟库 alliance_data/<区号>-<同盟名>.sqlite（区号取同盟号 public_id 前缀，如 X6172）
 *   个人库 user_data/<账号>-<游戏名>.sqlite
 * 盟名/游戏名变更时自动把旧文件重命名到新名；主库没登记或区号未知时回退数字名。
 * aid→文件名的映射持久化在 alliance_data/_names.json，扫库/补列/备份都认它。 */
function sanitizeDbFile(s) {
  let t = String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, '');
  t = t.replace(/^\.+/, '').slice(0, 80).replace(/\.+$/, '');
  return t || '';
}
const ALLIANCE_NAMES_PATH = path.join(ALLIANCE_DIR, '_names.json');
let allianceNamesCache = null;
function loadAllianceNames() {
  if (allianceNamesCache) return allianceNamesCache;
  try { allianceNamesCache = JSON.parse(fs.readFileSync(ALLIANCE_NAMES_PATH, 'utf8')) || {}; } catch (_) { allianceNamesCache = {}; }
  if (typeof allianceNamesCache !== 'object' || !allianceNamesCache) allianceNamesCache = {};
  return allianceNamesCache;
}
function saveAllianceNames(reg) {
  allianceNamesCache = reg;
  try {
    fs.writeFileSync(ALLIANCE_NAMES_PATH + '.tmp', JSON.stringify(reg, null, 2));
    fs.renameSync(ALLIANCE_NAMES_PATH + '.tmp', ALLIANCE_NAMES_PATH);
  } catch (e) { console.warn('[db] 同盟库命名登记写入失败:', (e && e.message) || e); }
}
const allianceFileNameCache = new Map();
const allianceRenameBusy = new Set();
/* 目标显示名：区号-同盟名.sqlite；拿不到（主库没起来/盟未登记/区号还是 SITE 占位）返回 null → 回退数字名 */
function allianceDisplayNameOf(rootAid) {
  const key = String(Number(rootAid) || 0);
  if (allianceFileNameCache.has(key)) return allianceFileNameCache.get(key);
  let out = null;
  try {
    const st = db.prepare('SELECT name, public_id FROM alliances WHERE id = ?');
    st.bind([Number(key)]);
    const row = st.step() ? st.getAsObject() : null;
    st.free();
    const nm = row ? String(row.name || '').trim() : '';
    const pid = row ? String(row.public_id || '') : '';
    const m = /^([A-Za-z]*\d+)-[A-DF-NP-Z]{4}$/.exec(pid);   // X6172-LKDN / 13238-SMYR / S17227-JLSD
    const zone = m ? m[1] : '';
    if (nm && zone && zone !== 'SITE') out = sanitizeDbFile(zone + '-' + nm) + '.sqlite';
  } catch (_) { out = null; }
  allianceFileNameCache.set(key, out);
  return out;
}
/* 落盘→关连接→改名→登记。重命名期间 allianceDbPath 对本盟直接走旧名，避免递归。 */
function migrateAllianceFile(rootAid, fromName, want, reg) {
  allianceRenameBusy.add(String(rootAid));
  try {
    let final = want;
    const holder = Object.keys(reg).find((a) => a !== String(rootAid) && reg[a] === want);
    if (holder) final = want.replace(/\.sqlite$/, '') + '-' + rootAid + '.sqlite';   // 同名盟撞车加 aid 后缀
    const live = allianceConns.get(String(rootAid));
    if (live) {
      allianceConns.delete(String(rootAid));
      try { writeAllianceFile(rootAid, live.db.export()); } catch (_) {}
    }
    if (fromName && fromName !== final) {
      const from = path.join(ALLIANCE_DIR, fromName);
      const to = path.join(ALLIANCE_DIR, final);
      if (fs.existsSync(from)) {
        if (!fs.existsSync(to)) { try { fs.renameSync(from, to); } catch (_) { final = fromName; } }
        else final = fromName;
      }
    }
    reg[String(rootAid)] = final;
    saveAllianceNames(reg);
  } finally { allianceRenameBusy.delete(String(rootAid)); }
}
function allianceDbPath(aid) {
  const safe = String(aid).replace(/[^0-9]/g, '');
  if (!safe) throw new Error('非法同盟 ID: ' + aid);
  if (!fs.existsSync(ALLIANCE_DIR)) fs.mkdirSync(ALLIANCE_DIR, { recursive: true });
  const reg = loadAllianceNames();
  let cur = reg[safe] || null;
  if (!cur && fs.existsSync(path.join(ALLIANCE_DIR, safe + '.sqlite'))) cur = safe + '.sqlite';
  const want = allianceDisplayNameOf(safe);
  if (want && cur !== want && !allianceRenameBusy.has(safe)) migrateAllianceFile(safe, cur, want, reg);
  const file = reg[safe] || cur || (safe + '.sqlite');
  return path.join(ALLIANCE_DIR, file);
}
/* 列出全部同盟库：登记名优先，遗留数字名兜底。返回 Map aid -> 文件名 */
function listAllianceFiles() {
  const out = new Map();
  const reg = loadAllianceNames();
  for (const [a, f] of Object.entries(reg)) { if (/^\d+$/.test(a)) out.set(Number(a), f); }
  try {
    for (const f of fs.readdirSync(ALLIANCE_DIR)) {
      const m = /^(\d+)\.sqlite$/.exec(f);
      if (m && !out.has(Number(m[1]))) out.set(Number(m[1]), f);
    }
  } catch (_) {}
  return out;
}
function writeAllianceFile(aid, data) {
  const p = allianceDbPath(aid);
  const tmp = tmpNameFor(p);
  fs.writeFileSync(tmp, dbcodec.encode(Buffer.from(data)));
  fs.renameSync(tmp, p);
}

/* ===================== 页整理（VACUUM）=====================
 * 【2026-12-01】同一个 139MB 的盟库 VACUUM 之后只剩 40.4MB —— 71% 是历史
 * UPDATE/DELETE 留下的页内空洞（sql.js 的 export 会把这些空洞原样导出来）。
 * 整理掉以后磁盘占用直接降七成，落盘量 139MB→40MB（再 gzip 到 10MB），
 * 这块慢盘才追得上。每个库最多 6 天整理一次，小库跳过（整理它不划算）。 */
const VACUUM_MARK_PATH = path.join(DATA_DIR, '.vacuum.json');
const VACUUM_EVERY_MS = 6 * 24 * 3600 * 1000;
const VACUUM_MIN_BYTES = 4 * 1024 * 1024;
let vacuumMark = null;
function loadVacuumMark() {
  if (vacuumMark) return vacuumMark;
  try { vacuumMark = JSON.parse(fs.readFileSync(VACUUM_MARK_PATH, 'utf8')) || {}; }
  catch (_) { vacuumMark = {}; }
  return vacuumMark;
}
function saveVacuumMark() {
  try {
    fs.mkdirSync(path.dirname(VACUUM_MARK_PATH), { recursive: true });
    fs.writeFileSync(VACUUM_MARK_PATH, JSON.stringify(vacuumMark || {}, null, 2));
  } catch (_) { /* 标记写不进去最多多整理一次，不影响功能 */ }
}
/**
 * 需要时整理一个内存库。同步执行（sql.js 只能同步），大库会阻塞几秒，
 * 所以只在「打开库」这种低频时点调用，返回是否真的整理过。
 */
function maybeVacuum(conn, key, fileSize, label) {
  if (!conn || !conn.db) return false;
  const k = String(key);
  const mark = loadVacuumMark();
  const now = Date.now();
  if (mark[k] && now - Number(mark[k]) < VACUUM_EVERY_MS) return false;
  if (Number(fileSize || 0) > 0 && Number(fileSize) < VACUUM_MIN_BYTES) { mark[k] = now; saveVacuumMark(); return false; }
  const t0 = Date.now();
  try { conn.db.run('VACUUM'); } catch (e) {
    console.warn('[db] VACUUM 失败 ' + k + ':', (e && e.message) || e);
    return false;
  }
  mark[k] = now; saveVacuumMark();
  const ms = Date.now() - t0;
  if (ms >= 500) console.log('[db] VACUUM ' + (label || k) + ' 整理完成 ' + ms + 'ms');
  return true;
}
function fileSizeOf(fp) { try { return fs.statSync(fp).size; } catch (_) { return 0; } }

/* ===================== 个人库（免费账号）=====================
 * 0 档（观局）不绑同盟，过去的战报只留在浏览器 IndexedDB / 数据端本地，云端没有归属。
 * 现在每个账号一个独立库 user_data/<uid>.sqlite，规则：
 *   1) 只存战报类表（USER_TABLES）——队伍查询要的战报与阵容，其余表读写都不落个人库；
 *   2) 5028 实时行军 / 视野（march_* / sight_enemy）明确不存，写入直接丢弃；
 *   3) 同时打开的库有上限，超出按最久未用落盘并关闭（sql.js 全内存，不能无限开）；
 *   4) 7 天没有任何 push/pull 的库由 gcUserDbs() 删除（_index.json 记活跃时间）；
 *   5) 有同盟的账号仍走同盟库，这里只是「没同盟」时的兜底归属。
 * 自测/沙箱用 CRM_USER_DIR 指到临时目录，别碰生产 user_data。
 * ============================================================ */
const USER_DIR = process.env.CRM_USER_DIR
  ? path.resolve(process.env.CRM_USER_DIR)
  : (STORAGE_ROOT ? path.join(STORAGE_ROOT, 'user_data')
                  : path.join(__dirname, 'user_data'));
const USER_TABLES = new Set([
  'battle_report_other', 'battle_report', 'battle_report_ai', 'battle_city',
  'attack_attendance', 'battle_challenge', 'player_team', 'player_info',
  // 【2026-11-28 全端审计】出兵指令是个人操作数据，免费账号也落自己的个人库
  'pcap_action'
]);
const REALTIME_TABLES = new Set(['march_speed', 'march_point', 'march_team_fp', 'sight_enemy']);
const USER_MAX_OPEN = Math.max(4, Number(process.env.CRM_USER_MAX_OPEN) || 40);
const USER_TTL_DAYS = Math.max(1, Number(process.env.CRM_USER_TTL_DAYS) || 7);
const USER_INDEX_PATH = path.join(USER_DIR, '_index.json');
const userConns = new Map();            // uid(string) -> { db, uid, usedAt, dirty }
const userPersistTimers = new Map();
const userPersistBusy = new Map();
const userIndex = { loaded: false, data: {}, dirty: false, timer: null };

function loadUserIndex() {
  if (userIndex.loaded) return userIndex.data;
  userIndex.loaded = true;
  try {
    const raw = fs.readFileSync(USER_INDEX_PATH, 'utf8');
    const obj = JSON.parse(raw);
    userIndex.data = (obj && typeof obj === 'object') ? obj : {};
  } catch (_) { userIndex.data = {}; }
  return userIndex.data;
}
function saveUserIndexSoon() {
  loadUserIndex();
  userIndex.dirty = true;
  if (userIndex.timer) return;
  userIndex.timer = setTimeout(() => {
    userIndex.timer = null;
    if (!userIndex.dirty) return;
    userIndex.dirty = false;
    try {
      if (!fs.existsSync(USER_DIR)) fs.mkdirSync(USER_DIR, { recursive: true });
      const tmp = USER_INDEX_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(userIndex.data, null, 2));
      fs.renameSync(tmp, USER_INDEX_PATH);
    } catch (e) { console.warn('[db] 个人库索引写入失败:', (e && e.message) || e); }
  }, 3000);
  if (userIndex.timer.unref) userIndex.timer.unref();
}
const userRenameBusy = new Set();
const userNameCache = new Map();   // uid -> { want, at }（60s TTL，游戏名刷新后一分钟内跟随）
/* 目标显示名：账号-游戏名.sqlite；主库没起来/账号不存在返回 null → 回退数字名 */
function userDisplayNameOf(uid) {
  const key = String(Number(uid) || 0);
  const hit = userNameCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.want;
  let out = null;
  try {
    const st = db.prepare('SELECT username, game_name FROM users WHERE id = ?');
    st.bind([Number(key)]);
    const row = st.step() ? st.getAsObject() : null;
    st.free();
    const a = row ? sanitizeDbFile(row.username) : '';
    if (a) {
      const b = row ? sanitizeDbFile(row.game_name) : '';
      out = sanitizeDbFile(a + '-' + (b || '未命名')) + '.sqlite';
    }
  } catch (_) { out = null; }
  userNameCache.set(key, { want: out, at: Date.now() });
  return out;
}
/* 落盘关连接→改名→登记到 _index.json 的 file 字段。 */
function migrateUserFile(uid, fromName, want, idx) {
  userRenameBusy.add(String(uid));
  try {
    let final = want;
    const holder = Object.keys(idx).find((u) => u !== String(uid) && idx[u] && idx[u].file === want);
    if (holder) final = want.replace(/\.sqlite$/, '') + '-' + uid + '.sqlite';   // 重名撞车加 uid 后缀
    try { closeUserConn(uid, true); } catch (_) {}
    if (fromName && fromName !== final) {
      const from = path.join(USER_DIR, fromName);
      const to = path.join(USER_DIR, final);
      if (fs.existsSync(from)) {
        if (!fs.existsSync(to)) { try { fs.renameSync(from, to); } catch (_) { final = fromName; } }
        else final = fromName;
      }
    }
    if (!idx[uid]) idx[uid] = {};
    idx[uid].file = final;
    saveUserIndexSoon();
  } finally { userRenameBusy.delete(String(uid)); }
}
function userDbPath(uid) {
  const safe = String(uid).replace(/[^0-9]/g, '');
  if (!safe) throw new Error('非法账号 ID: ' + uid);
  if (!fs.existsSync(USER_DIR)) fs.mkdirSync(USER_DIR, { recursive: true });
  const idx = loadUserIndex();
  const rec = idx[safe] || null;
  let cur = (rec && rec.file) || null;
  if (!cur && fs.existsSync(path.join(USER_DIR, safe + '.sqlite'))) cur = safe + '.sqlite';
  const want = userDisplayNameOf(safe);
  if (want && cur !== want && !userRenameBusy.has(safe)) migrateUserFile(safe, cur, want, idx);
  const file = ((idx[safe] && idx[safe].file) || cur || (safe + '.sqlite'));
  return path.join(USER_DIR, file);
}
/** 记录「这个账号最近同步过」，GC 只认这个时间（不是文件 mtime）。 */
function touchUserDb(uid, kind) {
  const n = Number(uid) || 0;
  if (!n) return;
  const idx = loadUserIndex();
  const key = String(n);
  const rec = idx[key] || (idx[key] = {});
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  rec.lastSyncAt = stamp;
  if (!rec.createdAt) rec.createdAt = stamp;
  if (kind === 'push') rec.pushes = (Number(rec.pushes) || 0) + 1;
  if (kind === 'pull') rec.pulls = (Number(rec.pulls) || 0) + 1;
  saveUserIndexSoon();
}
function scheduleUserPersist(uid) {
  const key = String(uid);
  const conn = userConns.get(key);
  if (conn) conn.dirty = true;
  const prev = userPersistTimers.get(key);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    userPersistTimers.delete(key);
    flushUserPersistAsync(key);
  }, 300);
  if (timer.unref) timer.unref();
  userPersistTimers.set(key, timer);
}
async function flushUserPersistAsync(key) {
  const conn = userConns.get(key);
  if (!conn || !conn.db) return;
  if (userPersistBusy.get(key)) return;
  userPersistBusy.set(key, true);
  // 共用全局写盘链
  await enqueueDiskWrite(async () => {
    let data = null;
    try { data = conn.db.export(); } catch (_) { data = null; }
    try {
      if (data) {
        const p = userDbPath(key);
        const tmp = tmpNameFor(p);
        await fs.promises.writeFile(tmp, await dbcodec.encodeAsync(Buffer.from(data)));
        await fs.promises.rename(tmp, p);
        conn.dirty = false;
      }
    } catch (e) {
      console.error('[db] 个人库落盘失败 ' + key + ':', (e && e.message) || e);
    }
  });
  userPersistBusy.set(key, false);
}
/** 关掉一个个人库（必要时先落盘），返回是否真的关过。 */
function closeUserConn(uid, flush) {
  const key = String(uid);
  const conn = userConns.get(key);
  if (!conn) return false;
  if (flush && conn.dirty) {
    try {
      const data = conn.db.export();
      const p = userDbPath(key);
      const tmp = tmpNameFor(p);
      fs.writeFileSync(tmp, dbcodec.encode(Buffer.from(data)));
      fs.renameSync(tmp, p);
    } catch (e) { console.warn('[db] 个人库关闭前落盘失败 ' + key + ':', (e && e.message) || e); }
  }
  try { conn.db && conn.db.close(); } catch (_) { /* ignore */ }
  userConns.delete(key);
  const t = userPersistTimers.get(key);
  if (t) { clearTimeout(t); userPersistTimers.delete(key); }
  return true;
}
function evictUserConns() {
  while (userConns.size >= USER_MAX_OPEN) {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [k, c] of userConns) {
      const at = c.usedAt || 0;
      if (at < oldest) { oldest = at; oldestKey = k; }
    }
    if (!oldestKey) break;
    closeUserConn(oldestKey, true);
    console.log('[db] 个人库超出上限，已释放 ' + oldestKey + '（当前 ' + userConns.size + ' 个）');
  }
}
/** 懒加载个人库：不存在则按主库 schema 建一个。 */
function getUConn(uid) {
  const key = String(Number(uid) || 0);
  if (!key || key === '0') throw new Error('个人库需要账号 ID');
  const hit = userConns.get(key);
  if (hit) { hit.usedAt = Date.now(); return hit; }
  evictUserConns();
  const p = userDbPath(key);
  let udb;
  if (!fs.existsSync(p)) {
    udb = new SQL.Database();
    copySchemaFromMain(udb);
    try {
      const tmp0 = tmpNameFor(p);
      fs.writeFileSync(tmp0, dbcodec.encode(Buffer.from(udb.export())));
      fs.renameSync(tmp0, p);
    } catch (e) { console.warn('[db] 个人库初始落盘失败:', (e && e.message) || e); }
    console.log('[db] 新建个人库:', p);
  } else {
    udb = new SQL.Database(new Uint8Array(dbcodec.readDbFileSync(p)));
    try { copySchemaFromMain(udb); } catch (_) { /* 已存在则忽略 */ }
  }
  const conn = { db: udb, uid: Number(key), usedAt: Date.now(), dirty: false };
  // 个人库也可能攒下页内空洞（战报表反复覆盖写），顺手整理一次
  try {
    if (maybeVacuum(conn, 'u' + key, fileSizeOf(p), '个人库 ' + key)) scheduleUserPersist(key);
  } catch (_) { /* 整理失败不影响使用 */ }
  try { applyColumnAdditions(conn, COLUMN_ADDITIONS); } catch (_) { /* 忽略 */ }
  try {
    udb.run('CREATE INDEX IF NOT EXISTS ix_bro_battle_id ON battle_report_other(battle_id)');
    udb.run('CREATE INDEX IF NOT EXISTS ix_bro_ts ON battle_report_other(time_str, id)');
    for (const t of SYNC_TABLES) {
      try { udb.run('CREATE INDEX IF NOT EXISTS ix_' + t + '_sync_seq ON ' + t + '(sync_seq)'); } catch (_) {}
    }
  } catch (_) { /* 表还没建就跳过 */ }
  userConns.set(key, conn);
  return conn;
}
/**
 * 清理 7 天没有任何同步的个人库。
 * @param {{days?:number}} opts
 * @returns {{scanned:number, kept:number, deleted:number[], errors:string[]}}
 */
function gcUserDbs(opts) {
  const days = Math.max(1, Number(opts && opts.days) || USER_TTL_DAYS);
  const cutoff = Date.now() - days * 86400000;
  const idx = loadUserIndex();
  const out = { scanned: 0, kept: 0, deleted: [], errors: [] };
  let names = [];
  try { names = fs.readdirSync(USER_DIR); } catch (_) { return out; }
  for (const name of names) {
    if (!/\.sqlite$/.test(name) || name.startsWith('_')) continue;
    let uid = null;
    const m = /^(\d+)\.sqlite$/.exec(name);
    if (m) {
      uid = m[1];
    } else {
      // 【2026-11-28】命名库（账号-游戏名.sqlite）：从索引反查归属
      for (const [u, rec] of Object.entries(idx)) {
        if (rec && rec.file === name) { uid = u; break; }
      }
    }
    if (!uid) continue;
    out.scanned++;
    const rec = idx[uid];
    let last = 0;
    if (rec && rec.lastSyncAt) last = Date.parse(String(rec.lastSyncAt).replace(' ', 'T'));
    if (!last) {
      try { last = fs.statSync(path.join(USER_DIR, name)).mtimeMs; } catch (_) { last = 0; }
    }
    if (last && last > cutoff) { out.kept++; continue; }
    try { closeUserConn(uid, true); } catch (_) { /* ignore */ }
    try {
      fs.unlinkSync(path.join(USER_DIR, name));
      delete idx[uid];
      saveUserIndexSoon();
      out.deleted.push(Number(uid));
    } catch (e) {
      out.errors.push(uid + ': ' + ((e && e.message) || e));
    }
  }
  if (out.deleted.length) console.log('[db] 个人库清理：删除 ' + out.deleted.length + ' 个（' + days + ' 天无同步）');
  return out;
}
function userDataStats() {
  const idx = loadUserIndex();
  let files = 0;
  let bytes = 0;
  try {
    for (const n of fs.readdirSync(USER_DIR)) {
      if (!/\.sqlite$/.test(n) || n.startsWith('_')) continue;
      files++;
      try { bytes += fs.statSync(path.join(USER_DIR, n)).size; } catch (_) { /* ignore */ }
    }
  } catch (_) { /* 目录还没建 */ }
  return {
    dir: USER_DIR, files, bytes, open: userConns.size, maxOpen: USER_MAX_OPEN,
    ttlDays: USER_TTL_DAYS, tracked: Object.keys(idx).length, tables: Array.from(USER_TABLES)
  };
}

// 同盟库各自一个防抖定时器：写哪个盟就落哪个盟。
// 以前只落主库，同盟库要等到进程退出才落 —— 进程被强杀（更新/断电）时，
// 刚上报的成员名单、战报会整段丢失，表现为「网页上数据停在某天」。
const alliancePersistTimers = new Map();
/* 批量写入期间暂停落盘：增量转码一轮要更新上万行，200ms 防抖会在每个分片间隙
   触发一次 14MB 的 export+写盘（每次 1~2 秒），实测能把事件循环堵出 20~35 秒。
   暂停后只在结束时统一落一次。 */
let _persistPaused = false;
const _pausedAids = new Set();

// 【2026-11-22】同盟库落盘同样改成异步 + 节流。原因与主库一致：
// writeFileSync 写几十 MB 时会整段堵死事件循环（实测这块盘写 8MB 要 20 秒）。
// 首次写 200ms 后落盘；持续写入时最多每 6 秒落一次。
const alliancePersistFirstAt = new Map();
const alliancePersistBusy = new Map();
const alliancePersistPending = new Map();
async function flushAlliancePersistAsync(key) {
  alliancePersistFirstAt.delete(key);
  if (alliancePersistBusy.get(key)) { alliancePersistPending.set(key, true); return; }
  const conn = allianceConns.get(key);
  if (!conn) return;
  alliancePersistBusy.set(key, true);
  let total = 0;
  // 与主库/个人库共用一条写盘链（见 enqueueDiskWrite 注释）
  await enqueueDiskWrite(async () => {
    const t0 = Date.now();
    let data = null;
    try { data = conn.db.export(); } catch (e) { data = null; }
    try {
      if (data) {
        const fp = allianceDbPath(key);
        const tmp = tmpNameFor(fp);
        await fs.promises.writeFile(tmp, await dbcodec.encodeAsync(Buffer.from(data)));
        await fs.promises.rename(tmp, fp);
      }
    } catch (e) { console.error('[db] 同盟库落盘失败 ' + key + ':', (e && e.message) || e); }
    total = Date.now() - t0;
  });
  if (total >= 1500) console.warn('[db] 同盟库 ' + key + ' 落盘耗时 ' + total + 'ms（异步，未阻塞事件循环）');
  alliancePersistBusy.set(key, false);
  if (alliancePersistPending.get(key)) {
    alliancePersistPending.set(key, false);
    // 冷却 5 秒再落下一轮（理由同主库：一次写盘几十秒，连续落盘会把磁盘占满）
    const t = setTimeout(() => flushAlliancePersistAsync(key), 5000);
    if (t.unref) t.unref();
  }
}
function scheduleAlliancePersist(aid) {
  const key = String(aid);
  if (_persistPaused) { _pausedAids.add(key); return; }
  const now = Date.now();
  if (!alliancePersistFirstAt.has(key)) alliancePersistFirstAt.set(key, now);
  const prev = alliancePersistTimers.get(key);
  if (prev) clearTimeout(prev);
  // 【2026-12-01】单次间隔 6s → 60s：最大的盟库 139MB，这块盘写一次要 87~258 秒，
  // 6 秒节流等于「落完立刻又落」，磁盘长期 100% 占用，健康检查都会超时。
  // 代价是进程被强杀时最多丢 1 分钟的增量（有 backup/ 与显式 persist 兜底）。
  if (now - alliancePersistFirstAt.get(key) >= 60000) {
    alliancePersistTimers.delete(key);
    flushAlliancePersistAsync(key);
    return;
  }
  const timer = setTimeout(() => {
    alliancePersistTimers.delete(key);
    flushAlliancePersistAsync(key);
  }, 200);
  if (timer.unref) timer.unref();
  alliancePersistTimers.set(key, timer);
}
function pausePersist() { _persistPaused = true; }
function resumePersist() {
  _persistPaused = false;
  const list = Array.from(_pausedAids);
  _pausedAids.clear();
  for (const k of list) scheduleAlliancePersist(k);
}
exports.pausePersist = pausePersist;
exports.resumePersist = resumePersist;

function schedulePersistFor(aid) {
  if (aid === undefined || aid === null || String(aid) === '') return;
  scheduleAlliancePersist(aid);
}
// 把主库当前完整 schema（表 + 索引 + 视图）复制到新建的同盟库，
// 保证同盟库自包含、不会缺任何表（含那些只在运行时由其它模块补建的表）。
function copySchemaFromMain(adb) {
  if (!db) return;
  const stmt = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'");
  const sqls = [];
  try {
    while (stmt.step()) { const s = stmt.getAsObject().sql; if (s) sqls.push(s); }
  } finally { stmt.free(); }
  for (const s of sqls) { try { adb.run(s); } catch (e) { /* 同名索引/表已存在则忽略 */ } }
}

// 【#72 团改版】挂在同盟下面的团，共用上级同盟的库文件。
// 否则团的成员行会落到 alliance_data/<团id>.sqlite，而父同盟的成员查询
// 是在自己的库里按 alliance_id IN (自己, 下级团) 找的 —— 团里的人就永远看不见。
// 只对「团」生效：分盟（kind='sub' 的同盟）历史上是各自独立建盟、各自有库，不动它们。
const rootAidCache = new Map();
/* 数据路由：团 → 上级同盟库（parent_id）；同盟 → 合并后的主库（data_root_id）。
   两步都走同一张表，循环依赖由 seen 兜底。
   data_root_id 为「同盟数据库管理器」的合并开关：把本盟的数据路由到另一个盟的库文件，
   两边读写同一个库 = 合并展示；关掉即恢复各自独立。 */
function rootAidOf(aid) {
  const n = Number(aid) || 0;
  if (!n) return n;
  const hit = rootAidCache.get(n);
  if (hit !== undefined) return hit;
  let cur = n;
  const seen = new Set();
  for (let i = 0; i < 12; i++) {
    if (seen.has(cur)) break;
    seen.add(cur);
    let row = null;
    try {
      const st = db.prepare('SELECT parent_id, org_type, data_root_id FROM alliances WHERE id = ?');
      st.bind([cur]);
      if (st.step()) row = st.getAsObject();
      st.free();
    } catch (e) {
      // 老库还没补 data_root_id 列：退回只按团归属找
      try {
        const st = db.prepare('SELECT parent_id, org_type FROM alliances WHERE id = ?');
        st.bind([cur]);
        if (st.step()) row = st.getAsObject();
        st.free();
      } catch (e2) { row = null; }
    }
    if (!row) break;
    const parent = Number(row.parent_id) || 0;
    const isLegionOrg = String(row.org_type || 'alliance') !== 'alliance';
    if (isLegionOrg && parent) { cur = parent; continue; }
    const dataRoot = Number(row.data_root_id) || 0;
    if (dataRoot && dataRoot !== cur) { cur = dataRoot; continue; }
    break;
  }
  rootAidCache.set(n, cur);
  return cur;
}
function invalidateAidCache() { rootAidCache.clear(); allianceFileNameCache.clear(); }

// 懒加载某同盟库（不存在则建库 + 复制主库完整 schema）
// 【#72】团挂在同盟下面时，共用上级同盟的库文件（见 rootAidOf）。
function getAConn(aid) {
  const rootAid = rootAidOf(aid);
  const key = String(rootAid);
  if (allianceConns.has(key)) return allianceConns.get(key);
  const p = allianceDbPath(rootAid);
  let adb;
  if (!fs.existsSync(p)) {
    adb = new SQL.Database();
    copySchemaFromMain(adb);
    writeAllianceFile(rootAid, adb.export());
    console.log('[db] 新建同盟库:', p);
  } else {
    adb = new SQL.Database(new Uint8Array(dbcodec.readDbFileSync(p)));
    // 兜底补建缺失表（老同盟库可能缺列/缺表），保持与主库一致
    try { copySchemaFromMain(adb); } catch (e) { /* 已存在则忽略 */ }
  }
  const conn = { db: adb };
  // 打开时顺手整理页（6 天一次），整理过就排一次落盘把瘦身后的库写回磁盘
  try {
    if (maybeVacuum(conn, String(rootAid), fileSizeOf(p), '同盟库 ' + rootAid)) scheduleAlliancePersist(rootAid);
  } catch (_) { /* 整理失败不影响使用 */ }
  // 同盟库同样要补列：分库后每个 alliance_data/<aid>.sqlite 是独立文件，
  // 主库的 ALTER 迁不到它们身上，缺列会让 INSERT 直接报错。
  try { applyColumnAdditions(conn, COLUMN_ADDITIONS); } catch (e) { /* 忽略 */ }
  // 同盟库的索引：以前 ensureIndexes() 只在主库跑，同盟库一张索引都没有。
  // 战报去重现在要按 battle_id 查，几万行全表扫会明显拖慢入库，这里补上两条最要紧的。
  try {
    adb.run('CREATE INDEX IF NOT EXISTS ix_bro_battle_id ON battle_report_other(battle_id)');
    adb.run("CREATE INDEX IF NOT EXISTS ix_bro_time ON battle_report_other(IFNULL(time_str,'') DESC, id DESC)");
    // 裸列索引：表达式索引（上面那条）在 WHERE time_str >= ? 上用不到，
    // 战场执行按时间段取数只能全表扫（18 天 1128ms vs 517ms）。这条专供范围查询 + 按时间排序。
    adb.run('CREATE INDEX IF NOT EXISTS ix_bro_ts ON battle_report_other(time_str, id)');
    // 清掉早期版本临时建的重名索引（idx_bro_*），保留统一命名的 ix_bro_*，避免重复索引拖慢入库
    try { adb.run('DROP INDEX IF EXISTS idx_bro_time'); } catch (e) {}
    try { adb.run('DROP INDEX IF EXISTS idx_bro_xy'); } catch (e) {}
  } catch (e) { /* 表还没建就跳过 */ }
  allianceConns.set(key, conn);
  return conn;
}

/* ===================== 同盟数据库合并（数据层） =====================
   「同盟数据库管理器」的合并开关靠 alliances.data_root_id 实现：A 合并进 B 后，
   A 的读写全部路由到 B 的库文件（rootAidOf 处理），于是两边数据进同一个库、页面合并展示。
   开启/关闭各做一次数据搬迁，避免「合并期间抓到的数据在关掉后凭空消失」：
     开启：A 的库 → B 的库
     关闭：B 的库 → A 的库（合并期间新增的都在 B 里）
   拷贝策略：优先按自然键去重（战报 battle_id / 成员快照 snap_date+name 等）；
   没有自然键的表按主键 id 判重，id 被占就丢掉 id 让目标库自增，绝不覆盖已有行。 */
const MERGE_NATURAL_KEYS = {
  battle_report_other: ['battle_id'],
  battle_report: ['battle_id'],
  battle_report_ai: ['battle_id'],
  team_user: ['snap_date', 'name'],
  player_info: ['role_name'],
  battle_city: ['city_name']
};

// 绕过 data_root 路由，直接拿到「某个 aid 自己的库文件」（合并搬迁时必须这样）
function openRawAConn(aid) {
  const key = String(aid);
  const live = allianceConns.get(key);
  const p = allianceDbPath(aid);
  if (live) return { adb: live.db, live: true, path: p };
  let adb;
  if (!fs.existsSync(p)) {
    adb = new SQL.Database();
    copySchemaFromMain(adb);
  } else {
    adb = new SQL.Database(new Uint8Array(dbcodec.readDbFileSync(p)));
    try { copySchemaFromMain(adb); } catch (e) { /* 已存在则忽略 */ }
  }
  return { adb, live: false, path: p };
}

function tableColumnsOf(adb, tbl) {
  const out = [];
  try {
    const st = adb.prepare('PRAGMA table_info(' + tbl + ')');
    while (st.step()) out.push(st.getAsObject().name);
    st.free();
  } catch (e) { /* 表不存在 */ }
  return out;
}

function copyAllianceData(fromAid, toAid) {
  const f = Number(fromAid) || 0;
  const t = Number(toAid) || 0;
  if (!f || !t || f === t) return { tables: 0, rows: 0, skipped: 0 };
  const src = openRawAConn(f);
  const dst = openRawAConn(t);
  const out = { tables: 0, rows: 0, skipped: 0, errors: [] };
  for (const tbl of ALLIANCE_TABLES) {
    const scols = tableColumnsOf(src.adb, tbl);
    if (!scols.length) continue;
    const dcols = tableColumnsOf(dst.adb, tbl);
    if (!dcols.length) continue;
    const cols = scols.filter(c => dcols.includes(c));
    if (!cols.length) continue;
    const hasId = cols.includes('id');
    const keyCols = (MERGE_NATURAL_KEYS[tbl] || []).filter(c => cols.includes(c) && c !== 'id');
    const insCols = cols.filter(c => !(hasId && c === 'id'));
    const q = (list) => list.map(c => '"' + c + '"').join(',');
    let sel, insAll = null, insNew = null, hasIdSt = null, hasKeySt = null;
    try {
      sel = src.adb.prepare('SELECT ' + q(cols) + ' FROM ' + tbl);
      if (hasId) {
        insAll = dst.adb.prepare('INSERT OR IGNORE INTO ' + tbl + ' (' + q(cols) + ') VALUES (' + cols.map(() => '?').join(',') + ')');
        hasIdSt = dst.adb.prepare('SELECT 1 AS v FROM ' + tbl + ' WHERE id = ?');
      }
      if (insCols.length) {
        insNew = dst.adb.prepare('INSERT OR IGNORE INTO ' + tbl + ' (' + q(insCols) + ') VALUES (' + insCols.map(() => '?').join(',') + ')');
      }
      if (keyCols.length) {
        hasKeySt = dst.adb.prepare('SELECT 1 AS v FROM ' + tbl + ' WHERE ' + keyCols.map(c => '"' + c + '" = ?').join(' AND '));
      }
    } catch (e) {
      out.errors.push(tbl + ': ' + ((e && e.message) || e));
      continue;
    }
    let n = 0;
    try {
      while (sel.step()) {
        const row = sel.getAsObject();
        const id = hasId ? row.id : null;
        // id 已被目标库占用 → 说明可能是搬迁过的同一行，先按自然键认一下
        let idTaken = false;
        if (hasIdSt && id != null) {
          hasIdSt.bind([id]);
          idTaken = hasIdSt.step();
          hasIdSt.reset();
        }
        if (idTaken) {
          let dup = false;
          if (hasKeySt) {
            const kv = keyCols.map(c => (row[c] === undefined ? null : row[c]));
            if (kv.some(v => v == null || v === '')) dup = false;
            else { hasKeySt.bind(kv); dup = hasKeySt.step(); hasKeySt.reset(); }
          }
          if (dup) { out.skipped++; continue; }
          if (!insNew) { out.skipped++; continue; }
          insNew.run(insCols.map(c => (row[c] === undefined ? null : row[c])));
        } else if (insAll) {
          insAll.run(cols.map(c => (row[c] === undefined ? null : row[c])));
        } else if (insNew) {
          insNew.run(insCols.map(c => (row[c] === undefined ? null : row[c])));
        }
        n++;
      }
      if (n) { out.tables++; out.rows += n; }
    } catch (e) {
      out.errors.push(tbl + ': ' + ((e && e.message) || e));
    } finally {
      try { sel.free(); } catch (e) {}
      try { if (insAll) insAll.free(); } catch (e) {}
      try { if (insNew) insNew.free(); } catch (e) {}
      try { if (hasIdSt) hasIdSt.free(); } catch (e) {}
      try { if (hasKeySt) hasKeySt.free(); } catch (e) {}
    }
  }
  // 落盘：常驻连接走防抖写盘，临时连接直接写文件
  try {
    if (src.live) scheduleAlliancePersist(f); else fs.writeFileSync(src.path, Buffer.from(src.adb.export()));
  } catch (e) { out.errors.push('落盘 ' + f + ': ' + ((e && e.message) || e)); }
  try {
    if (dst.live) scheduleAlliancePersist(t); else fs.writeFileSync(dst.path, Buffer.from(dst.adb.export()));
  } catch (e) { out.errors.push('落盘 ' + t + ': ' + ((e && e.message) || e)); }
  console.log(`[db] 同盟库合并 ${f} → ${t}：${out.tables} 张表 ${out.rows} 行，跳过重复 ${out.skipped}`);
  return out;
}
exports.copyAllianceData = copyAllianceData;

// 数据库管理器用：某个盟（按数据路由后的真实库）的数据量与新鲜度
exports.allianceDataStats = (aid) => {
  const n = Number(aid) || 0;
  if (!n) return null;
  const root = rootAidOf(n);
  const conn = getAConn(root);
  const one = (sql) => {
    try {
      const st = conn.db.prepare(sql);
      let v = 0;
      if (st.step()) v = st.getAsObject().v;
      st.free();
      return v;
    } catch (e) { return 0; }
  };
  let size = 0;
  try { size = fs.statSync(allianceDbPath(root)).size; } catch (e) { size = 0; }
  return {
    aid: n, rootAid: Number(root) || n, shared: Number(root) !== n,
    sizeBytes: size,
    battles: Number(one('SELECT COUNT(*) AS v FROM battle_report_other')) || 0,
    battlesLast: one('SELECT MAX(time_str) AS v FROM battle_report_other') || null,
    teamUsers: Number(one('SELECT COUNT(*) AS v FROM team_user')) || 0,
    teamSnapLast: one('SELECT MAX(snap_date) AS v FROM team_user') || null,
    players: Number(one('SELECT COUNT(*) AS v FROM player_info')) || 0,
    members: Number(one('SELECT COUNT(*) AS v FROM alliance_members WHERE alliance_id = ' + n)) || 0
  };
};
// 解析 SQL 主表名：按语句类型取目标表，避免 INSERT...SELECT 误判成 FROM 后面的表
function firstTableOf(sql) {
  const s = String(sql || '').trim();
  if (/^insert/i.test(s)) {
    const m = s.match(/into\s+([a-z_][a-z0-9_]*)/i);
    return m ? m[1].toLowerCase() : null;
  }
  if (/^update/i.test(s)) {
    const m = s.match(/update\s+([a-z_][a-z0-9_]*)/i);
    return m ? m[1].toLowerCase() : null;
  }
  if (/^delete/i.test(s)) {
    const m = s.match(/delete\s+from\s+([a-z_][a-z0-9_]*)/i);
    return m ? m[1].toLowerCase() : null;
  }
  const m = s.match(/from\s+([a-z_][a-z0-9_]*)/i);
  return m ? m[1].toLowerCase() : null;
}
let lastWriteConn = null;
// 选库：返回 { db }（主库或同盟库）
let _noCtxWarned = false;

/* ---------- 跨库 SQL 体检 ----------
 * 选库只看语句里第一个 FROM 的表名。分库之后，像
 *   SELECT (SELECT COUNT(*) FROM role), (SELECT COUNT(*) FROM battle_report)
 * 这种「首表在主库、后面又引用同盟表」的语句会整条落到主库 ——
 * 主库里同盟表只剩空壳，于是页面上的数字永远是 0，还不会报错。
 * 这里把这类语句抓出来告警（同一条只喊一次），避免以后再踩。
 */
const _sqlRouteChecked = new Map();
let _routeWarned = 0;
function checkMixedSql(sql) {
  let issue = _sqlRouteChecked.get(sql);
  if (issue !== undefined) return issue;
  issue = null;
  if (_sqlRouteChecked.size < 3000 && /from|join/i.test(sql)) {
    const tables = [];
    const re = /\b(?:from|join)\s+([a-z_][a-z0-9_]*)/gi;
    let m;
    while ((m = re.exec(sql))) tables.push(m[1].toLowerCase());
    if (tables.length > 1 && !ALLIANCE_TABLES.has(tables[0])) {
      const mixed = tables.find(t => ALLIANCE_TABLES.has(t));
      if (mixed) issue = `首表 ${tables[0]} 会走主库，但语句引用了同盟表 ${mixed}`;
    }
  }
  _sqlRouteChecked.set(sql, issue);
  return issue;
}

function routeConn(sql, opts) {
  const issue = checkMixedSql(sql);
  if (issue && _routeWarned < 40) {
    _routeWarned += 1;
    console.warn('[db] 跨库 SQL（可能查到空数据）：' + issue + ' → ' + String(sql).replace(/\s+/g, ' ').slice(0, 160));
  }
  opts = opts || {};
  if (opts.main) return { db };
  let aid = null;
  if (opts.alliance) {
    aid = (opts.aid != null) ? opts.aid : (allianceCtx.getStore() && allianceCtx.getStore().aid);
  } else {
    const tbl = firstTableOf(sql);
    if (tbl && ALLIANCE_TABLES.has(tbl)) {
      aid = (allianceCtx.getStore() && allianceCtx.getStore().aid);
      if (aid == null && opts.aid != null) aid = opts.aid;
    }
  }
  // aid 为 0 或空 = 无有效同盟上下文：先看是不是免费账号（有 uid），再回退主库。
  if (aid && aid !== 0) {
    // 【#72】团挂在同盟下面时，落到上级同盟的库文件；conn.aid 记真实的上级 id，落盘才对得上
    const rootAid = rootAidOf(aid);
    const conn = getAConn(rootAid);
    conn.aid = Number(rootAid);
    return conn;
  }
  /* 免费账号（0 档）：没有同盟但有 uid → 落 user_data/<uid>.sqlite。
     只允许战报类表；5028 实时行军/视野和同盟协作类表一律不落个人库
     （返回 db=null 的哑连接，run 静默丢弃，get/all 返回空结果）。 */
  const ctxUid = Number((allianceCtx.getStore() || {}).uid) || 0;
  if (!aid && ctxUid) {
    const tbl = firstTableOf(sql);
    if (tbl && ALLIANCE_TABLES.has(tbl)) {
      if (!USER_TABLES.has(tbl)) return { db: null, drop: true, uid: ctxUid, table: tbl };
      const uconn = getUConn(ctxUid);
      uconn.usedAt = Date.now();
      return uconn;
    }
  }
  if (!_noCtxWarned && (opts.alliance || (firstTableOf(sql) && ALLIANCE_TABLES.has(firstTableOf(sql))))) {
    _noCtxWarned = true;
    console.warn('[db] 警告：同盟表查询缺少有效上下文，已兜底回主库（正常请求不应出现）');
  }
  return { db };
}
// 显式指定同盟的查询（公开接口 / 站长管理视角用）
function runA(aid, sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: ns, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const c = getAConn(rootAidOf(aid)); lastWriteConn = c; c.db.run(ns, paramsObj); schedulePersistFor(rootAidOf(aid));
}
function getA(aid, sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: ns, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const stmt = getAConn(aid).db.prepare(ns);
  try { stmt.bind(paramsObj); if (stmt.step()) { const o = stmt.getAsObject(); return o || null; } return null; }
  finally { stmt.free(); }
}
function allA(aid, sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: ns, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const stmt = getAConn(aid).db.prepare(ns);
  const rows = [];
  try { stmt.bind(paramsObj); while (stmt.step()) { const o = stmt.getAsObject(); if (o) rows.push(o); } }
  finally { stmt.free(); }
  return rows;
}

/* 【2026-11-22】高频、可丢的诊断类表：写这些表不立即触发主库落盘。
   原因：主库 8MB，每次落盘要 db.export() 全库序列化 + 写盘；数据端活跃时
   这几张表每秒被写多次，等于把 8MB 反复刷盘，磁盘/CPU 一紧张事件循环就被拖住。
   这些数据只是日志与数据获取心跳，丢最多 60 秒，由兜底定时器统一落盘。
   业务表（成员/战报/队伍…）不受影响，照旧即时落盘。 */
const VOLATILE_TABLES = new Set([
  'structured_logs', 'visit_log', 'pcap_frame_probe', 'pcap_session', 'pcap_action'
]);
function tableOfSql(sql) {
  const t = String(sql || '').trim();
  let m = /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+["'`\[]?(\w+)/i.exec(t);
  if (m) return m[1].toLowerCase();
  m = /^\s*REPLACE\s+INTO\s+["'`\[]?(\w+)/i.exec(t);
  if (m) return m[1].toLowerCase();
  m = /^\s*UPDATE\s+(?:OR\s+\w+\s+)?["'`\[]?(\w+)/i.exec(t);
  if (m) return m[1].toLowerCase();
  m = /^\s*DELETE\s+FROM\s+["'`\[]?(\w+)/i.exec(t);
  if (m) return m[1].toLowerCase();
  return '';
}
let volatileDirty = false;
function schedulePersistForSql(sql) {
  const t = tableOfSql(sql);
  if (t && VOLATILE_TABLES.has(t)) { volatileDirty = true; return; }
  schedulePersist();
}
// 兜底：只有诊断表被写过时，最迟 60 秒落一次盘
const volatileTimer = setInterval(() => {
  try { if (volatileDirty) { volatileDirty = false; schedulePersist(); } } catch (_) {}
}, 60000);
if (volatileTimer.unref) volatileTimer.unref();

/** 执行写操作（INSERT/UPDATE/DELETE）。返回 undefined（sql.js 不返回 lastID/changes） */
function run(sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: newSql, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const conn = routeConn(sql);
  // 个人库不存的表（5028 行军/视野、同盟协作表）：静默丢弃，别落主库污染全局数据
  if (!conn.db) return;
  lastWriteConn = conn;
  ensureTx(conn);
  conn.db.run(newSql, paramsObj);
  // 写到同盟库/个人库的，落盘那个库（否则进程被强杀时这段数据会整段丢）
  if (conn.aid) schedulePersistFor(conn.aid);
  else if (conn.uid) scheduleUserPersist(conn.uid);
  else schedulePersistForSql(sql);
}

/** 查询单行，返回 object 或 null */
function get(sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: newSql, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const rc = routeConn(sql);
  if (!rc.db) return null;
  const stmt = rc.db.prepare(newSql);
  try {
    stmt.bind(paramsObj);
    if (stmt.step()) {
      const obj = stmt.getAsObject();
      return obj || null;
    }
    return null;
  } finally {
    stmt.free();
  }
}

/** 查询多行，返回 object[] */
function all(sql, ...rest) {
  const np = normalizeParams(rest);
  const { sql: newSql, paramsObj } = np.alreadyConverted
    ? { sql, paramsObj: np.converted }
    : convertPlaceholders(sql, np.values);
  const rc = routeConn(sql);
  if (!rc.db) return [];
  const stmt = rc.db.prepare(newSql);
  const rows = [];
  try {
    stmt.bind(paramsObj);
    while (stmt.step()) {
      const obj = stmt.getAsObject();
      if (obj) rows.push(obj);
    }
  } finally {
    stmt.free();
  }
  return rows;
}

// 事务：惰性在「实际被写入的库」上 BEGIN，保证同盟表的写也进事务；
// 跨库写入（极少见）只会在第一个库上开事务，第二个库直接写并告警。
let txConn = null;
function ensureTx(conn) {
  if (!txConn || !conn || !conn.db) return;
  if (!txConn.started) {
    try { conn.db.run('BEGIN'); txConn.started = true; txConn.conn = conn; }
    catch (e) { /* ignore */ }
  } else if (txConn.conn !== conn && !txConn.warned) {
    txConn.warned = true;
    console.warn('[db] 跨库事务：部分写入未纳入同一事务');
  }
}

/** sql.js 模拟 transaction：惰性在首个被写入的库上 BEGIN ... COMMIT / ROLLBACK */
function transaction(fn) {
  return (...args) => {
    const prev = txConn;
    txConn = { started: false, conn: null, warned: false };
    try {
      const result = fn(...args);
      if (txConn.started && txConn.conn) {
        txConn.conn.db.run('COMMIT');
        // 事务提交后立刻把同盟库/个人库落盘：别等防抖（事务里可能又开了新事务）
        if (txConn.conn.aid) schedulePersistFor(txConn.conn.aid);
        else if (txConn.conn.uid) scheduleUserPersist(txConn.conn.uid);
      }
      return result;
    } catch (err) {
      if (txConn.started && txConn.conn) { try { txConn.conn.db.run('ROLLBACK'); } catch (_) { /* ignore */ } }
      throw err;
    } finally {
      txConn = prev;
    }
  };
}

/** 拿到最后一个 INSERT 的 rowid（sql.js 不返回，手动查最后一次写入的库） */
function lastInsertRowid() {
  const conn = lastWriteConn || { db };
  if (!conn || !conn.db) return null;
  const stmt = conn.db.prepare('SELECT last_insert_rowid() AS id');
  try {
    if (stmt.step()) { const o = stmt.getAsObject(); return o ? o.id : null; }
    return null;
  } finally {
    stmt.free();
  }
}

// ========== 建表 SQL ==========
const INIT_SQL = `
CREATE TABLE IF NOT EXISTS role (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  db_name TEXT DEFAULT '',
  main INTEGER DEFAULT 0,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS player_info (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id TEXT,
  role_name TEXT,
  role_id TEXT,
  alliance_name TEXT,
  index_xy TEXT,
  fen_name TEXT,
  fashion INTEGER,
  popularity INTEGER,
  likes INTEGER,
  intro TEXT,
  ip TEXT,
  location TEXT,
  birthday TEXT,
  gender TEXT,
  school TEXT,
  family TEXT,
  union_name TEXT,
  office TEXT,
  office_id INTEGER,
  group_name TEXT,
  server_name TEXT,
  power INTEGER,
  login_days INTEGER,
  max_season_kill INTEGER,
  max_wu INTEGER,
  max_power INTEGER,
  season_count INTEGER,
  max_siege INTEGER,
  max_kill_team TEXT,
  max_demolish INTEGER,
  scenic_count INTEGER,
  achievement_count INTEGER,
  raw_json TEXT,
  update_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS download_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  sort INTEGER DEFAULT 0,
  key TEXT DEFAULT '',
  version TEXT DEFAULT '',
  updated TEXT DEFAULT '',
  desc TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS team_user (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snap_date TEXT,
  name TEXT,
  role_id TEXT,
  power INTEGER DEFAULT 0,
  contribute_total INTEGER DEFAULT 0,
  contribute_week INTEGER DEFAULT 0,
  wu INTEGER DEFAULT 0,
  join_time INTEGER DEFAULT 0,
  join_time_str TEXT,
  group_name TEXT,
  pos TEXT
);

CREATE TABLE IF NOT EXISTS team_user_day (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT,
  group_name TEXT,
  join_time INTEGER DEFAULT 0,
  join_time_str TEXT,
  power INTEGER DEFAULT 0,
  snap_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS battle_city (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS battle_report (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  city_name TEXT,
  attack_name TEXT,
  slz INTEGER DEFAULT 0,
  sum_num INTEGER DEFAULT 0,
  gj_num INTEGER DEFAULT 0,
  cq_num INTEGER DEFAULT 0,
  group_name TEXT,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS battle_report_ai (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tab TEXT,
  union_name TEXT,
  group_name TEXT,
  name TEXT,
  sum_num INTEGER DEFAULT 0,
  jg_num INTEGER DEFAULT 0,
  gs_num INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS battle_report_other (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  battle_id TEXT,
  attack_name TEXT,
  defend_name TEXT,
  result INTEGER DEFAULT 0,
  result_str TEXT,
  time_str TEXT,
  wid_name TEXT,
  attack_hp INTEGER DEFAULT 0,
  attack_now INTEGER DEFAULT 0,
  attack_union_name TEXT,
  defend_hp INTEGER DEFAULT 0,
  defend_now INTEGER DEFAULT 0,
  defend_union_name TEXT,
  attack_hero TEXT,
  defend_hero TEXT,
  all_exp TEXT,
  mvp_svp_pos TEXT,
  x_coord INTEGER,
  y_coord INTEGER,
  battle_extra TEXT,
  is_city INTEGER DEFAULT 0,
  is_ai INTEGER DEFAULT 0,
  first_occupy INTEGER DEFAULT 0,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS baowu (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tab TEXT,
  name TEXT,
  code TEXT,
  code_code_name TEXT,
  gong_shi INTEGER DEFAULT 0,
  money INTEGER DEFAULT 0,
  followers INTEGER DEFAULT 0,
  time_str TEXT
);

CREATE TABLE IF NOT EXISTS battle_challenge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_id TEXT,
  battle_id TEXT,
  alliance_name TEXT,
  account_full_id TEXT,
  content TEXT,
  time_str TEXT
);

CREATE TABLE IF NOT EXISTS attack_attendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  battle_id TEXT UNIQUE,
  place TEXT,
  coord TEXT,
  attack_name TEXT,
  group_name TEXT,
  defend_name TEXT,
  kind TEXT DEFAULT 'main',
  win INTEGER DEFAULT 0,
  kills INTEGER DEFAULT 0,
  result INTEGER DEFAULT 0,
  result_str TEXT,
  time_str TEXT,
  source_client TEXT,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS leaderboard (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  region_name TEXT,
  group_name TEXT,
  name TEXT,
  power INTEGER DEFAULT 0,
  number INTEGER DEFAULT 0,
  category TEXT DEFAULT 'all'
);

CREATE TABLE IF NOT EXISTS pcap_session (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT UNIQUE,
  last_seen TEXT DEFAULT (datetime('now','localtime')),
  packet_count INTEGER DEFAULT 0,
  cmds TEXT,
  tu_stat TEXT
);

-- 数据端「未知命令原始帧采样」诊断表：
-- 成员名单命令号一直没对上（历史 103 从未出现）时，靠它反查真实命令号与帧结构。
-- 只存文本片段，不入库业务表。
CREATE TABLE IF NOT EXISTS pcap_frame_probe (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id TEXT,
  cmd INTEGER,
  size INTEGER,
  payload_len INTEGER,
  sample TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS pcap_action (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT,
  x_coord INTEGER,
  y_coord INTEGER,
  land_level INTEGER,
  land_kind TEXT,
  land_name TEXT,
  garrison_level INTEGER,
  garrison_count INTEGER,
  team_key TEXT,
  heros TEXT,
  troop TEXT,
  total_troops INTEGER,
  arrive_clock TEXT,
  arrive_time TEXT,
  march_seconds INTEGER,
  march_distance REAL,
  enemy_troops INTEGER,
  time_str TEXT,
  snap_date TEXT,
  source_client TEXT,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS march_speed (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  march_id TEXT,
  player TEXT,
  alliance TEXT,
  from_coord TEXT,
  to_coord TEXT,
  distance REAL,
  seconds INTEGER,
  speed_gpm REAL,
  sec_per_grid REAL,
  source TEXT DEFAULT '5028',
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

-- 队伍指纹：把「玩家 + 阵容 + 等级」和它的理论行军速度绑在一起，
-- 用于从 5028 的实测速度反查是哪一支队伍（武将升级会让速度漂移，见 diff_level）。
CREATE TABLE IF NOT EXISTS march_team_fp (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_key TEXT NOT NULL,          -- 玩家名（512 里唯一够用的标识）
  role_id TEXT,
  alliance_name TEXT,
  team_key TEXT NOT NULL,          -- 阵容签名：三个武将名按 大营/中军/前锋 拼
  heroes TEXT,                     -- JSON [{name,id,level,position,speed}]
  hero_count INTEGER DEFAULT 0,
  level_max INTEGER DEFAULT 0,
  hero_min_speed REAL,             -- 按当前等级算的最慢武将面板速度
  panel_speed REAL,                -- 队伍面板速度 = hero_min_speed + 80 + 20
  troop TEXT,
  side TEXT,
  source TEXT,                     -- battle / teamquery / 5028
  evidence_count INTEGER DEFAULT 1,  -- 被印证过几次（越多越可信）
  first_seen TEXT,
  last_seen TEXT,
  last_march_id TEXT,
  battle_ref TEXT,
  UNIQUE(role_key, team_key)
);

-- 据点归属：从 5028 的「驻守队」学来的「这个坐标是谁的地盘」。
-- 调动 = 往自己的据点运兵（速度 ×3）；出征 = 打别人的地块。
CREATE TABLE IF NOT EXISTS march_point (
  coord TEXT PRIMARY KEY,
  alliance TEXT,
  owner_role TEXT,
  hits INTEGER DEFAULT 1,
  first_seen TEXT,
  last_seen TEXT
);

CREATE TABLE IF NOT EXISTS sight_enemy (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  player_name TEXT,
  alliance_name TEXT,
  hero_name TEXT,
  troop TEXT,
  countdown INTEGER,
  screen_x INTEGER,
  screen_y INTEGER,
  time_str TEXT,
  snap_date TEXT,
  source_client TEXT,
  create_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS player_team (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role_key TEXT NOT NULL,
  role_name TEXT,
  role_id TEXT,
  alliance_name TEXT,
  team_key TEXT,
  hero_names TEXT,
  hero_count INTEGER DEFAULT 0,
  troop TEXT,
  level_max INTEGER DEFAULT 0,
  skill_names TEXT,
  gear_names TEXT,
  heros TEXT,
  side TEXT,
  battle_ref TEXT,
  time_str TEXT,
  source TEXT DEFAULT 'battle',
  source_client TEXT,
  first_seen TEXT,
  update_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS ix_player_team_role ON player_team(role_key, team_key);
CREATE INDEX IF NOT EXISTS ix_player_team_name ON player_team(role_name);

/* 会员「同盟/团绑定」：把账号绑定到游戏内具体的同盟或团，绑定数量受会员等级限制。
   kind: main=同区主盟, sub=同区分盟, cross=跨区同盟, legion=团 */
CREATE TABLE IF NOT EXISTS user_alliance_binds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  server TEXT NOT NULL,
  alliance_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'main',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  UNIQUE(user_id, server, alliance_name, kind)
);
CREATE INDEX IF NOT EXISTS ix_uab_user ON user_alliance_binds(user_id, kind);

CREATE TABLE IF NOT EXISTS team_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hero_name TEXT NOT NULL,
  display_name TEXT,
  status TEXT,
  countdown INTEGER,
  seq_index INTEGER,
  icon_score REAL,
  time_str TEXT,
  snap_date TEXT,
  source_client TEXT,
  update_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS ix_team_status_hero ON team_status(hero_name);

CREATE TABLE IF NOT EXISTS build_status (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  build_name TEXT NOT NULL,
  level INTEGER,
  countdown INTEGER,
  kind TEXT,
  time_str TEXT,
  snap_date TEXT,
  source_client TEXT,
  update_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS ix_build_status_name ON build_status(build_name);

CREATE TABLE IF NOT EXISTS monitor_state (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE,
  state TEXT,
  update_time TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS lineup_recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER DEFAULT 0,
  created_at TEXT,
  enemy_key TEXT,
  enemy_name TEXT,
  enemy_alliance TEXT,
  our_key TEXT,
  our_name TEXT,
  our_alliance TEXT,
  runs INTEGER DEFAULT 0,
  sim_win REAL DEFAULT 0,
  sim_draw REAL DEFAULT 0,
  sim_lose REAL DEFAULT 0,
  sim_score REAL DEFAULT 0,
  observed_battles INTEGER DEFAULT 0,
  observed_win INTEGER DEFAULT 0,
  observed_draw INTEGER DEFAULT 0,
  observed_lose INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  verified_at TEXT
);

/* 支付订单：微信支付（或后续其它网关）下单后落一条，回调/模拟通知确认到账后把会员等级写给 users。
   status: pending=待支付, paid=已支付(已发货), closed=已关闭/过期, refunded=已退款
   amount 单位为「分」，与微信支付一致；tier 指向 SITE_TIERS 的等级（仅 1/2/3 可购买） */
CREATE TABLE IF NOT EXISTS pay_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  order_no TEXT NOT NULL UNIQUE,
  tier INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  currency TEXT DEFAULT 'CNY',
  status TEXT NOT NULL DEFAULT 'pending',
  gateway TEXT DEFAULT 'wechat',
  trade_no TEXT,
  paid_at TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  expire_at TEXT,
  raw_notify TEXT,
  pay_method TEXT DEFAULT 'manual',
  submitted_at TEXT,
  confirmed_by INTEGER,
  note TEXT
);
CREATE INDEX IF NOT EXISTS ix_pay_order_no ON pay_orders(order_no);
CREATE INDEX IF NOT EXISTS ix_pay_user ON pay_orders(user_id, status);
CREATE INDEX IF NOT EXISTS ix_pay_status ON pay_orders(status, id);
CREATE TABLE IF NOT EXISTS pay_settings (
  k TEXT PRIMARY KEY,
  v TEXT,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- 访问统计：前端页面级埋点（不是每个 HTTP 请求，SPA 下那样会把接口调用也算成访问）
CREATE TABLE IF NOT EXISTS visit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,                                  -- epoch 秒，范围查询与去重都靠它
  hit_time TEXT DEFAULT (datetime('now','localtime')),  -- 便于人工查看
  day TEXT,                                             -- YYYY-MM-DD，按天聚合
  hour INTEGER,                                         -- 0-23，时段分布
  page TEXT,                                            -- 页面标识（dashboard / battle / admin:data …）
  path TEXT,                                            -- 原始路径
  referer TEXT,
  ip TEXT,
  ua TEXT,
  device TEXT,                                          -- mobile / tablet / pc
  visitor TEXT,                                         -- 匿名访客指纹（IP + UA 摘要）
  user_id INTEGER
);

-- 游戏内同盟实时概况（数据端 cmd 100 下发的同盟对象，字段名是明文 JSON key）。
-- 用途：网页上的成员表来自数据获取入库的历史快照，会比游戏里慢；
-- 这里存游戏自己报的 total_member，页面就能显示「游戏内 378 人 / 已采集 370 人」，
-- 而不是让用户对着一张 370 行的表怀疑数据获取坏了。
-- 【2026-11-29 区服维度】union_id 是每服独立编号，X108 的倾丨天上人间和 X6172 的
-- 漢丨建宁中兴撞同一个 1007，曾把两个盟的概况互相覆盖。同一 union_id 按
-- (union_id, zone_key) 分行存；zone_key 与 user_alliance_bindings 的口径一致
-- （sid:<serviceId> / srv:<serverName>），老数据行 zone_key 为 NULL。
CREATE TABLE IF NOT EXISTS game_union_info (
  union_id INTEGER NOT NULL,
  zone_key TEXT,
  service_id TEXT,
  server_name TEXT,
  union_name TEXT,
  total_member INTEGER,
  total_member_history INTEGER,
  level INTEGER,
  power INTEGER,
  leader_id INTEGER,
  leader_name TEXT,
  notice TEXT,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
`;

// ========== 公开 DAL 函数（签名与 better-sqlite3 版完全一致） ==========

// ---------- Role ----------
exports.rolePage = (roleName, page, size) => {
  const offset = page * size;
  let sql = 'SELECT * FROM role WHERE 1=1';
  let countSql = 'SELECT COUNT(*) AS total FROM role WHERE 1=1';
  if (roleName) {
    sql += ' AND role_name LIKE ?';
    countSql += ' AND role_name LIKE ?';
  }
  sql += ' ORDER BY id DESC LIMIT ? OFFSET ?';

  const total = roleName
    ? get(countSql, '%' + roleName + '%')
    : get(countSql);

  const list = roleName
    ? all(sql, '%' + roleName + '%', size, offset)
    : all(sql, size, offset);

  return { list, total: (total && total.total) || 0 };
};

exports.saveRole = (roleName, description, dbName) => {
  const existing = get('SELECT id FROM role WHERE role_name = ?', roleName);
  if (existing) {
    const err = new Error('角色名已存在');
    err.code = 'DUPLICATE';
    throw err;
  }
  run('INSERT INTO role (role_name, description, db_name) VALUES (?, ?, ?)',
    roleName, description || '', dbName || (roleName + '数据库'));
  return lastInsertRowid();
};

exports.setMainRole = (id) => {
  run('UPDATE role SET main = 0');
  run('UPDATE role SET main = 1 WHERE id = ?', id);
};

exports.setRoleDb = (id, dbName) => {
  run('UPDATE role SET db_name = ? WHERE id = ?', dbName, id);
};

// 数据获取侧的「我方」同盟：只认主角色主公簿里的游戏同盟名 + 最近一次成员快照，
// 与「同盟管理工具」里系统建立的同盟互不相干，避免两边的同盟数据混成一份
exports.myGameUnion = (ownerUid) => {
  // 【2026-12-01】主公簿改回「同盟内共享读」：判定「我方同盟」时也用全库的主公簿。
  // 一个账号只抓过几个人时，光靠自己那几条会把「我方」算成对面那个盟。
  const uid = 0;
  const pv = '';
  const role = get('SELECT * FROM role WHERE main = 1 ORDER BY id DESC LIMIT 1')
    || get('SELECT * FROM role ORDER BY id DESC LIMIT 1');
  let unionName = '';
  if (role) {
    const pi = get(`SELECT union_name, alliance_name FROM player_info WHERE role_name = ?
          ${pv} ORDER BY update_time DESC LIMIT 1`, uid ? [role.role_name, uid] : [role.role_name]);
    unionName = String((pi && (pi.union_name || pi.alliance_name)) || '').trim();
  }
  if (!unionName) {
    // 没登记主角色时先按「与成员名单重合最多的同盟名」判定：
    // 主公簿里自家成员和敌军都会被抓到，只数出现次数会认错阵营。
    const snapD = latestCleanSnapDate();
    if (snapD) {
      const snap = { d: snapD };
      const best = get(`SELECT IFNULL(NULLIF(p.union_name, ''), NULLIF(p.alliance_name, '')) AS name, COUNT(*) AS c
        FROM player_info p JOIN team_user t ON t.name = p.role_name AND t.snap_date = ?
        WHERE IFNULL(NULLIF(p.union_name, ''), NULLIF(p.alliance_name, '')) IS NOT NULL${pv.replace(/owner_uid/g, 'p.owner_uid')}
        GROUP BY name ORDER BY c DESC LIMIT 1`, uid ? [snap.d, uid] : [snap.d]);
      unionName = String((best && best.name) || '').trim();
    }
  }
  if (!unionName) {
    // 连成员名单都没有时，退回主公簿里出现最多的同盟名
    const top = get(`SELECT IFNULL(NULLIF(union_name, ''), NULLIF(alliance_name, '')) AS name, COUNT(*) AS c
      FROM player_info
      WHERE IFNULL(NULLIF(union_name, ''), NULLIF(alliance_name, '')) IS NOT NULL${pv}
      GROUP BY name ORDER BY c DESC LIMIT 1`, uid ? [uid] : []);
    unionName = String((top && top.name) || '').trim();
  }
  // 成员快照本身就是「我方同盟名单」，不依赖 role 表是否有记录（只认人数合规的完整快照）
  const latestSnap = latestCleanSnapDate();
  let members = latestSnap
    ? all('SELECT name FROM team_user WHERE snap_date = ?', latestSnap).map(r => r.name)
    : [];
  if (unionName) {
    members = members.concat(all(`SELECT role_name AS name FROM player_info WHERE union_name = ?${pv}`,
      uid ? [unionName, uid] : [unionName]).map(r => r.name));
  }
  members = [...new Set(members.map(x => String(x || '').trim()).filter(Boolean))];
  return { roleId: role ? role.id : null, roleName: role ? role.role_name : '', unionName, members };
};

// ---------- Player Info ----------
const PLAYER_PROFILE_COLUMNS = [
  'service_id', 'role_name', 'role_id', 'alliance_name', 'index_xy', 'fen_name',
  'fashion', 'popularity', 'likes', 'intro', 'ip', 'location', 'birthday', 'gender', 'school',
  'family', 'union_name', 'office', 'office_id', 'group_name', 'server_name', 'power',
  'login_days', 'max_season_kill', 'max_wu', 'max_power', 'season_count',
  'max_siege', 'max_kill_team', 'max_demolish', 'scenic_count', 'achievement_count',
  'raw_json', 'update_time'
];

/** 旧版 jar 的主公簿只解得出 5 个字段，Python 数据端才是全的。
 *  一边都在写同一张表，所以规定：残缺快照不许顶掉已经抓全的那条，否则网页上
 *  已经填满的字段会被旧版同步每隔几十秒抹平成「—」，看着就像根本没抓到。 */
const PLAYER_HEAD_FIELDS = ['rawJson', 'power', 'indexXy', 'loginDays', 'maxWu', 'ip'];
const isFullPlayer = (d) => PLAYER_HEAD_FIELDS.some(k => d[k] !== null && d[k] !== undefined && d[k] !== '');

exports.insertPlayerInfo = (data, opts) => {
  // 每个角色保留一条最新快照：再看同一个人会覆盖，看别人则新增，不会互相顶掉
  // 【2026-12-01 改回「读取共享」】主公簿不再按「角色 + 抓取账号」各留一条：
  //   同一套库 = 同一个同盟，坐标面板要能看到别人（含数据端、含别的成员）抓的敌方，
  //   否则换个账号登录就只剩自己抓的那几个人。归属仍记在 owner_uid 上（只作审计），
  //   一个 role 只保留一条快照，后来者覆盖前者 —— 也因此不会出现同名角色两条。
  const ownerUid = Number(opts && opts.ownerUid) || Number(data && data.ownerUid) || 0;
  const key = data.roleId ? ['role_id', String(data.roleId)]
            : (data.roleName ? ['role_name', String(data.roleName)] : null);
  if (key) {
    const ownScope = key[0] + ' = ?';
    const ownParams = [key[1]];
    const prev = get('SELECT raw_json, power, index_xy FROM player_info WHERE ' + ownScope + ' LIMIT 1', ownParams);
    const prevFull = !!(prev && (prev.raw_json || prev.power || prev.index_xy));
    if (prevFull && !isFullPlayer(data)) return;
    run('DELETE FROM player_info WHERE ' + ownScope, ownParams);
  }
  run(
    `INSERT INTO player_info (service_id, role_name, role_id, alliance_name, index_xy, fen_name,
       fashion, popularity, likes, intro, ip, location, birthday, gender, school, family, union_name,
       office, office_id, group_name, server_name, power, login_days, max_season_kill, max_wu, max_power,
       season_count, max_siege, max_kill_team, max_demolish, scenic_count, achievement_count, raw_json, owner_uid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    data.serviceId || null,
    data.roleName || null,
    data.roleId || null,
    data.allianceName || null,
    data.indexXy || null,
    data.fenName || null,
    data.fashion == null ? null : data.fashion,
    data.popularity == null ? null : data.popularity,
    data.likes == null ? null : data.likes,
    data.intro || null,
    data.ip || null,
    data.location || null,
    data.birthday || null,
    data.gender || null,
    data.school || null,
    data.family || null,
    data.unionName || null,
    data.office || null,
    Number(data.officeId) > 0 ? Number(data.officeId) : null,
    data.groupName || null,
    data.serverName || null,
    data.power == null ? null : data.power,
    data.loginDays == null ? null : data.loginDays,
    data.maxSeasonKill == null ? null : data.maxSeasonKill,
    data.maxWu == null ? null : data.maxWu,
    data.maxPower == null ? null : data.maxPower,
    data.seasonCount == null ? null : data.seasonCount,
    data.maxSiege == null ? null : data.maxSiege,
    data.maxKillTeam || null,
    data.maxDemolish == null ? null : data.maxDemolish,
    data.scenicCount == null ? null : data.scenicCount,
    data.achievementCount == null ? null : data.achievementCount,
    data.rawJson || null,
    ownerUid || null
  );
};

/** 主公簿读取：同盟内共享（同库即同盟），不再按抓取账号过滤 ——
 *  坐标面板要能看到别人/数据端抓到的敌方主页；归属只记在 owner_uid 上作审计。 */
exports.getLatestPlayerInfo = () => {
  return get('SELECT * FROM player_info ORDER BY id DESC LIMIT 1') || null;
};

/** 库列是下划线，网页读的是驼峰；名字对不上时整页会全渲染成占位符，所以出口统一转一次 */
/** 坐标面板披露：IP 地址与 IP 属地不再对外展示，原始 JSON 也一并去掉（里面同样带 IP） */
const PROFILE_PRIVATE_KEYS = ['ip', 'location', 'rawJson'];
const toProfileRow = (row) => {
  if (!row) return row;
  const out = { id: row.id === undefined ? null : row.id };
  for (const column of PLAYER_PROFILE_COLUMNS) {
    const key = column.replace(/_([a-z0-9])/g, (m, c) => c.toUpperCase());
    out[key] = row[column] === undefined ? null : row[column];
  }
  out.officeName = officeName(row.office_id);
  for (const k of PROFILE_PRIVATE_KEYS) delete out[k];
  return out;
};

/** 主公簿全字段（缺省 null），供 /game/home 与首页 summary 使用 */
exports.getPlayerProfile = (ownerUid) => {
  return toProfileRow(exports.getLatestPlayerInfo(ownerUid) || {});
};

/** 所有看过的角色（每人一条最新快照），供坐标面板切换。同盟内共享。
 *  老库里同一个角色可能因为「按账号各留一条」的历史逻辑存在多行，
 *  这里按 role_id（缺则 role_name）去重，只留 update_time 最新的那条。 */
exports.listPlayerProfiles = (limit) => {
  const max = Math.max(1, Math.min(Number(limit) || 200, 500));
  const rows = all('SELECT * FROM player_info ORDER BY IFNULL(update_time,\'\') DESC, id DESC LIMIT ' + (max * 3));
  const seen = new Map();
  for (const r of rows) {
    const k = String(r.role_id || r.role_name || ('#' + r.id));
    if (!seen.has(k)) seen.set(k, r);
    if (seen.size >= max) break;
  }
  return [...seen.values()].map(toProfileRow);
};

// ---------- Download Links ----------
exports.listDownloads = () => {
  return all('SELECT * FROM download_links ORDER BY sort ASC, id ASC');
};

exports.addDownload = (name, url, sort, extra) => {
  const e = extra || {};
  run(
    `INSERT INTO download_links (name, url, sort, key, version, updated, desc, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))`,
    name, url, Number(sort) || 0,
    String(e.key || ''), String(e.version || ''), String(e.updated || ''), String(e.desc || '')
  );
  return lastInsertRowid();
};

exports.updateDownload = (id, fields) => {
  const current = get('SELECT * FROM download_links WHERE id = ?', id);
  if (!current) return false;
  const name = fields.name === undefined ? current.name : String(fields.name || '').trim();
  const url = fields.url === undefined ? current.url : String(fields.url || '').trim();
  const sort = fields.sort === undefined ? current.sort : (Number(fields.sort) || 0);
  const key = fields.key === undefined ? (current.key || '') : String(fields.key || '').trim();
  const version = fields.version === undefined ? (current.version || '') : String(fields.version || '').trim();
  const updated = fields.updated === undefined ? (current.updated || '') : String(fields.updated || '').trim();
  const desc = fields.desc === undefined ? (current.desc || '') : String(fields.desc || '').trim();
  run(`UPDATE download_links SET name = ?, url = ?, sort = ?, key = ?, version = ?, updated = ?, desc = ? WHERE id = ?`,
    name, url, sort, key, version, updated, desc, id);
  return true;
};

exports.deleteDownload = (id) => {
  run('DELETE FROM download_links WHERE id = ?', id);
};

// ---------- Team User ----------
exports.insertTeamUsers = (snapDate, list) => {
  // ---- 纪元护栏：重置前的旧快照一律拒收（2026-11-28）----
  // 所有 team_user 写入都走这里（WS + sync/push），按快照日期挡住
  // 数据端缓冲里残留的清库前多盟混合名单（实测 732 人 @11-27），防止二次串库。
  const _sd = String(snapDate || (Array.isArray(list) && list[0] && list[0].snapDate) || '');
  if (_sd && _sd.slice(0, 10) < DATA_EPOCH_DAY) return 0;
  // 行内自带旧 snapDate（增量帧形态）同样拒收：整批里只要有一条是旧快照就全批不要
  if (Array.isArray(list) && list.some((r) => {
    const d = String((r && (r.snapDate || r.snap_date)) || '').slice(0, 10);
    return d && d < DATA_EPOCH_DAY;
  })) return 0;
  // ---- 数值护栏：写库前先把明显不对的数清 0 ----
  // 2026-11-03 事故：数据端把 cmd 220（成员详细列表）当成老协议 cmd 103 套列下标，
  // 结果「武勋」列取到了入盟时间戳（1793341944）、「周贡献」取到了同盟 ID（1004）。
  // 9 个人的时间戳一加，看板就显示成「143 亿武勋」。
  // 清 0 之后，下面的 carryOverTeamUserFields 才会用上一份快照的真实值补上。
  if (Array.isArray(list)) {
    // ---- 剔除非成员行 ----
    // cmd 103 的帧里除了成员对象，还夹着同盟**分组条目**（[104,"天师",13985,…]），
    // 数据端按形状识别会把它们当成成员写进来：名单凭空多 12 个人，
    // 名字恰好是「天师 / 春风 / 子曰 / 猫 / 游龙…」这些分组名，人数永远比游戏里多一截。
    // 真实角色 ID 都是 5 位数（实测 10017~16008），分组 ID 是 3 位（81~202）。
    for (let i = list.length - 1; i >= 0; i--) {
      const rid = Number(list[i] && list[i].roleId);
      if (Number.isFinite(rid) && rid > 0 && rid < 1000) list.splice(i, 1);
    }
  }
  if (Array.isArray(list)) {
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      r.power = saneTeamNum(r.power, 200000);           // 势力值：真实 0~5 万，上限 20 万
      r.contributeWeek = saneTeamNum(r.contributeWeek, 5000000); // 周贡献：历史上限 9.8 万
      r.wu = saneTeamNum(r.wu, 5000000);               // 武勋：全盟合计才 269 万
    }
    // 还有一类脏值是「看起来合理」的：周贡献整批都等于同盟 ID（实测 1004）。
    // 真实贡献是累加出来的，几百号人不可能一模一样；出现大面积雷同就是取错列了。
    const cws = list.map((r) => (r && Number(r.contributeWeek)) || 0).filter((v) => v > 0);
    if (cws.length >= 3) {
      const freq = new Map();
      for (const v of cws) freq.set(v, (freq.get(v) || 0) + 1);
      for (const [v, c] of freq) {
        // 同一个值占到八成以上，且落在同盟 ID 的量级（< 1 万）→ 判定为取错列
        if (c >= cws.length * 0.8 && v < 10000) {
          for (const r of list) {
            if (r && Number(r.contributeWeek) === v) r.contributeWeek = 0;
          }
        }
      }
    }
  }
  const runOne = (snapDate, r) => {
    const { sql: newSql, paramsObj } = convertPlaceholders(
      `INSERT INTO team_user (snap_date, name, role_id, power, contribute_total, contribute_week, wu, join_time, join_time_str, group_name, pos)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.snapDate || snapDate,
        r.name || r.roleName || null,
        r.roleId || null,
        r.power || 0,
        // 总贡献：同源项目 stzbHelper 的 cmd103 布局里 [2] 是总贡献、[7] 是本周贡献
        r.contributeTotal || 0,
        r.contributeWeek || 0,
        r.wu || 0,
        r.joinTime || 0,
        r.joinTimeStr || null,
        r.groupName || r.group || null,
        // 主城坐标（cmd103 [6] / cmd220 [4] / 表协议 pos 字段），形如 "592,11"
        r.coord || r.pos || null
      ]
    );
    // 走 routed run()，确保 team_user 落到当前同盟库而非主库
    run(newSql, paramsObj);
  };

  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const snap = r.snapDate || snapDate;
      const nm = r.name || r.roleName || null;
      // 服务端兜底：拒绝把游戏的**配置表名**当成成员名。
      // 2026-11-03 实测旧版数据端误判 cmd 90005（邮件/资源帧），
      // 把 Tb_user_res / Tb_user_city / Tb_user_servant 等表名当成员写进了名单库，
      // 导致快照里出现 5 行垃圾成员。客户端已修，这里再挡一道，
      // 防止用户还在跑旧版数据端时继续污染。
      if (!nm || isTableNameLike(nm)) continue;
      // 同一天同一成员只保留最新一条快照，避免反复上传把名单堆成重复行
      run('DELETE FROM team_user WHERE snap_date = ? AND name = ?', snap, nm);
      runOne(snapDate, r);
    }
  });
  insertMany(list);
  // 新协议（cmd 5026）的成员帧只有「名字 + 战力 + 同盟信息」，
  // 没有贡献/武勋/入盟时间/分组。老协议（cmd 103）这些字段是齐的。
  // 直接写 0 会把老快照里的真实值抹掉，所以这里做**字段沿用**：
  // 新帧没带的字段，沿用该成员上一份快照里的值。
  carryOverTeamUserFields(snapDate, list);
  return list.length;
};

/**
 * 成员数值的合理性检查。超出量级、或者是 Unix 时间戳，一律当「没拿到」返回 0。
 * 宁可让服务端沿用上一份快照，也不能把错误数字写进库。
 */
function saneTeamNum(value, cap) {
  let n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  // 势力值在新协议里是定点数（11105801 = 11105 势力，低 3 位是编号）。
  // 旧版数据端直接传原值，页面就会显示「1110 万势力值」——这里再兜一次。
  if (cap <= 200000 && n > cap && n < 2000000000) n = Math.floor(n / 1000);
  if (n > cap) return 0;
  // 1.5e9 ~ 2.2e9 是 2017~2039 的 Unix 时间戳，绝不可能出现在这些字段里
  if (n >= 1500000000 && n <= 2200000000) return 0;
  return Math.round(n);
}

/**
 * 「有效成员快照」：返回指定快照（默认最新一份）的完整名单行。
 *
 * 【2026-11-28 口径变更】不再把历史快照合并进最新快照。
 * 以前的做法是：最新快照不足历史人数最多那份的一半时，把那份历史名单
 * 并进来保底 —— 结果就是「两次抓取的名单被揉成一份」：第一次抓取有、
 * 第二次已经退盟的人照样出现在最新记录里，页面人数永远降不下来。
 * 用户明确要求：同盟上限 380 人，两次抓取的名单各自独立，
 * 让用户自己选择展示哪一份；第一次有、第二次没有的人不显示。
 * 数据端侧配套改为「一次抓取 = 一个精确到分钟的新快照」（game_mapper._session_snap）。
 *
 * @param {string} [snapDate] 指定快照；不传取最新一份。返回行带 _snap（来源快照）。
 */
/**
 * 可用的最新成员快照：从新到旧挑第一份人数不超过单盟上限（380）的。
 *
 * 🔴【2026-12-03 事故】12-03 11:40 那份 534 人的快照是「自家 186 + 别的区服 348」
 * 混出来的（union_id 跨服撞号，闸门按 union_id 放行）。成员页/考勤/概览都读
 * MAX(snap_date)，于是一屏显示了两个服的人 —— 用户看到的就是「把所有人都放在
 * 一个盟里」。这里统一只认人数说得通的快照；全都不合规时退回 MAX。
 */
function latestCleanSnapDate() {
  try {
    const rows = all(`SELECT snap_date AS d, COUNT(*) AS n FROM team_user
      WHERE IFNULL(snap_date, '') <> ''
      GROUP BY snap_date ORDER BY snap_date DESC LIMIT 16`) || [];
    // 2026-12-03 第二轮：光「人数 ≤380」不够 —— 368 人的快照也可能是跨盟混抓。
    // 改成跨快照投票，只认在多数完整快照里都出现过的成员。
    const t = rosterSnap.pickTrustedSnap(rows, (d) =>
      all('SELECT name, role_id FROM team_user WHERE snap_date = ?', [d]) || []);
    return t.date || rosterSnap.pickSnapDate(rows);
  } catch (e) { return ''; }
}

function effectiveTeamUserRows(snapDate) {
  let cd = String(snapDate || '').trim();
  if (!cd) {
    cd = latestCleanSnapDate();
    if (!cd) {
      const cur = get('SELECT MAX(snap_date) AS d FROM team_user');
      cd = (cur && cur.d) || '';
    }
  }
  if (!cd) return { snapDate: '', rows: [] };
  const current = all('SELECT * FROM team_user WHERE snap_date = ?', [cd]);
  return { snapDate: cd, rows: current.map(normPowerRow) };
}

/**
 * 势力值读库兜底：历史上被写进库的定点数（11105801）就地转成 11105。
 * 真实势力值 0~5 万，超过 20 万一定是「忘了除以 1000」。
 */
function normPowerRow(row) {
  const p = Number(row && row.power);
  if (!Number.isFinite(p) || p <= 0) return row;
  if (p > 200000) row.power = p < 2000000000 ? Math.floor(p / 1000) : 0;
  return row;
}

/**
 * 像不像游戏的配置表名（而不是玩家名）。
 * 判据：含下划线 + 不含中文。真实玩家名几乎不会长这样。
 * 实例：Tb_user_res / Tb_user_city / Tb_user_servant / Tb_mail_receive。
 */
function isTableNameLike(name) {
  const text = String(name || '').trim();
  if (!text) return true;
  if (text.indexOf('_') < 0) return false;
  return !/[一-鿿]/.test(text);
}

/**
 * 沿用上一份快照里缺失的字段。
 * 只在「同一角色」之间沿用（优先 role_id，其次名字），避免同名不同人串数据。
 */
function carryOverTeamUserFields(snapDate, list) {
  if (!Array.isArray(list) || !list.length) return;
  // 数值字段：只有 > 0 才算「有值」；文本字段：非空才算「有值」。
  const NUMERIC = new Set(['contribute_week', 'contribute_total', 'wu', 'power', 'join_time']);
  for (const r of list) {
    const nm = r.name || r.roleName;
    if (!nm) continue;
    // 新帧里这些字段没值时才沿用
    const need = [];
    // 势力值：新协议给的是定点数（已由数据端除以 1000），拿到 0 就说明这帧没带
    if (!r.power) need.push('power');    if (!r.contributeWeek) need.push('contribute_week');
    if (!r.contributeTotal) need.push('contribute_total');
    if (!r.wu) need.push('wu');
    if (!r.joinTime) need.push('join_time');
    if (!r.joinTimeStr) need.push('join_time_str');
    if (!r.groupName && !r.group) need.push('group_name');
    if (!r.coord && !r.pos) need.push('pos');
    if (!need.length) continue;
    const roleId = r.roleId != null ? String(r.roleId) : null;
    const sets = [];
    const vals = [];
    // 各字段的「合理上界」：数据库里可能已经存在历史脏值（比如 2026-11-03
    // 那批把入盟时间戳写进武勋的行），沿用的时候必须跳过它们，
    // 否则脏值会一代代传下去，永远洗不掉。
    const CAP = { contribute_week: 5000000, contribute_total: 50000000, wu: 5000000, power: 200000 };
    for (const f of need) {
      // 【关键】要回溯到**最近一次有真实值**的快照，不能只看「上一份」。
      // 名单是分帧下发的，上一份快照很可能只有几个人、而且这些人是新抓的、
      // 字段全是 0 —— 只在上一份里找，就永远沿用不到 10-27 那份完整数据里的真值。
      let cond;
      if (f === 'join_time') {
        // 入盟时间本来就是 Unix 时间戳，反过来要求它必须落在时间戳区间
        cond = `IFNULL(join_time, 0) BETWEEN 1500000000 AND 2200000000`;
      } else if (NUMERIC.has(f)) {
        const cap = CAP[f] || 5000000;
        cond = `IFNULL(${f}, 0) > 0 AND IFNULL(${f}, 0) <= ${cap}`
          + ` AND NOT (IFNULL(${f}, 0) >= 1500000000 AND IFNULL(${f}, 0) <= 2200000000)`;
      } else {
        cond = `IFNULL(${f}, '') <> ''`;
      }
      const owner = roleId
        ? `(CAST(role_id AS TEXT) = ? OR name = ?)`
        : `name = ?`;
      const params = roleId ? [snapDate, roleId, nm] : [snapDate, nm];
      const hit = get(
        `SELECT ${f} AS v FROM team_user
          WHERE snap_date < ? AND ${cond} AND ${owner}
          ORDER BY snap_date DESC LIMIT 1`, params);
      if (!hit || hit.v === null || hit.v === undefined || hit.v === '' || hit.v === 0) continue;
      sets.push(`${f} = ?`);
      vals.push(hit.v);
    }
    if (!sets.length) continue;
    run(
      `UPDATE team_user SET ${sets.join(', ')} WHERE snap_date = ? AND name = ?`,
      [...vals, snapDate, nm]
    );
  }
}

exports.getTeamUserDates = () => {
  // 带人数：一次残缺的数据获取（只来了一两个人）会落下一份人数极少的快照，
  // 前端如果无脑选「最新那份」，整个成员页就只剩一两个人 —— 看起来像「抓不到数据」。
  // 把 n 一起给出去，前端据此挑一份完整的当默认视图。
  return all(`
    SELECT snap_date AS data, COUNT(*) AS n
    FROM team_user
    WHERE snap_date IS NOT NULL
    GROUP BY snap_date
    ORDER BY snap_date DESC
  `);
};

exports.getTeamUsersByDate = (date) => {
  // 别名保持和旧版 Java 接口一致：group / joinTimeStr，前端按这套 key 读取
  return all(`
    SELECT id, snap_date, name, role_id, power, contribute_total, contribute_week, wu,
           join_time, join_time_str, group_name AS "group", IFNULL(pos,'') AS coord
    FROM team_user
    WHERE snap_date = ?
    ORDER BY power DESC
  `, date);
};

exports.getTeamUserGroupWu = (date) => {
  return all(`
    SELECT
      group_name,
      SUM(wu) AS totalWu,
      ROUND(AVG(wu), 2) AS aveTotalWu,
      COUNT(*) AS memberCount
    FROM team_user
    WHERE snap_date = ?
    GROUP BY group_name
    ORDER BY totalWu DESC
  `, date);
};

exports.getTeamUserKai = () => {
  // 口径照抄旧版 CacheService.getTeamUserVoList2：
  // 取最近 4 个快照日期，最新一天为当前值，前 3 天分别为 power1/2/3，
  // 差值 cha1/2/3 = 当前战力 - 当时战力；当天不在名单里则记 0 并标「该时间未入盟」。
  const dateRows = all(`
    SELECT DISTINCT date(snap_time) AS d
    FROM team_user_day
    ORDER BY d DESC
    LIMIT 4
  `);
  const dates = dateRows.map(r => r.d).filter(Boolean);
  if (!dates.length) return [];

  const members = all(`
    SELECT name, group_name, join_time, join_time_str, power
    FROM team_user_day
    WHERE date(snap_time) = ?
  `, dates[0]);

  const history = dates.slice(1).map(day => {
    const map = {};
    for (const r of all('SELECT name, power FROM team_user_day WHERE date(snap_time) = ?', day)) {
      map[r.name] = r.power || 0;
    }
    return { day, map };
  });

  const NOT_JOINED = '该时间未入盟';
  const result = members.map(m => {
    const power = m.power || 0;
    const row = {
      name: m.name,
      group: m.group_name,
      joinTime: m.join_time,
      joinTimeStr: m.join_time_str,
      power
    };
    for (let i = 0; i < 3; i++) {
      const slot = i + 1;
      const hist = history[i];
      if (!hist) {
        row['power' + slot] = 0;
        row['cha' + slot] = power;
        row['joinTimeStr' + slot] = NOT_JOINED;
        continue;
      }
      const old = hist.map[m.name];
      if (old == null) {
        row['power' + slot] = 0;
        row['cha' + slot] = power;
        row['joinTimeStr' + slot] = NOT_JOINED;
      } else {
        row['power' + slot] = old;
        row['cha' + slot] = power - old;
        row['joinTimeStr' + slot] = hist.day;
      }
    }
    return row;
  });

  return result.sort((a, b) => (b.cha1 || 0) - (a.cha1 || 0));
};

exports.insertTeamUserDay = (list, snapDate) => {
  const day = String(snapDate || '').slice(0, 10) || new Date().toISOString().slice(0, 10);
  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const nm = r.name || r.roleName || null;
      // 一天一条历史点：重复上传只替换当天这条
      if (nm) run('DELETE FROM team_user_day WHERE name = ? AND date(snap_time) = ?', nm, day);
      run(
        `INSERT INTO team_user_day (name, group_name, join_time, join_time_str, power, snap_time)
         VALUES (?, ?, ?, ?, ?, ?)`,
        nm,
        r.groupName || null,
        r.joinTime || 0,
        r.joinTimeStr || null,
        r.power || 0,
        day
      );
    }
  });
  insertMany(list);
  return list.length;
};

// ---------- Battle ----------
exports.getBattleCities = () => {
  return all('SELECT name FROM battle_city ORDER BY id DESC');
};

exports.addBattleCity = (name) => {
  run('INSERT OR IGNORE INTO battle_city (name) VALUES (?)', name);
};

exports.getBattleReports = (cityName) => {
  // 别名与旧版一致：group / gjnum（前端按这套 key 读取）
  return all(`
    SELECT id, city_name, attack_name, slz, sum_num,
           gj_num AS gjnum, cq_num, group_name AS "group"
    FROM battle_report
    WHERE city_name = ?
    ORDER BY id DESC
  `, cityName);
};

exports.insertBattleReports = (cityName, list) => {
  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const attackName = r.attackName || r.attack_name || null;
      // 同一城池同一成员只保留一行，反复上传用新统计覆盖旧统计
      if (attackName) {
        run('DELETE FROM battle_report WHERE city_name = ? AND attack_name = ?', cityName, attackName);
      }
      run(
        `INSERT INTO battle_report (city_name, attack_name, slz, sum_num, gj_num, cq_num, group_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        cityName,
        attackName,
        r.slz || 0,
        r.sumNum || r.sum_num || 0,
        r.gjNum || r.gj_num || 0,
        r.cqNum || r.cq_num || 0,
        r.groupName || r.group_name || r.group || null
      );
    }
  });
  insertMany(list);
  return list.length;
};

exports.getBattleAiTabs = () => {
  return all('SELECT DISTINCT tab AS data FROM battle_report_ai WHERE tab IS NOT NULL');
};

exports.getBattleAiByTab = (tab) => {
  return all(`
    SELECT id, tab, union_name, group_name AS "group", name,
           sum_num, jg_num, gs_num
    FROM battle_report_ai
    WHERE tab = ?
    ORDER BY id DESC
  `, tab);
};

exports.insertBattleAi = (tab, list) => {
  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const name = r.name || null;
      const unionName = r.unionName || r.union_name || null;
      // 同一个页签下同一玩家只保留一行，反复上传用新统计覆盖旧统计
      if (name) {
        run(
          'DELETE FROM battle_report_ai WHERE tab = ? AND name = ? AND IFNULL(union_name, \'\') = ?',
          tab, name, unionName || ''
        );
      }
      run(
        `INSERT INTO battle_report_ai (tab, union_name, group_name, name, sum_num, jg_num, gs_num)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        tab,
        unionName,
        r.groupName || r.group_name || r.group || null,
        name,
        r.sumNum || r.sum_num || 0,
        r.jgNum || r.jg_num || 0,
        r.gsNum || r.gs_num || 0
      );
    }
  });
  insertMany(list);
  return list.length;
};

/** 同盟战报筛选条件构造（列表与聚合共用，保证口径一致） */
function buildBattleOtherWhere(keyword, result, o) {
  const conditions = [];
  const params = [];
  // 同盟战报的口径：野外两盟对战、双方兵力都 >= 10000。
  // 数据端改成全量上报后，打地/攻城/首占也进了这张表（战场沙盘要用），所以这条线挪到查询里。
  conditions.push('IFNULL(attack_hp,0) >= 10000 AND IFNULL(defend_hp,0) >= 10000');
  conditions.push('IFNULL(is_city,0) = 0 AND IFNULL(is_ai,0) = 0 AND IFNULL(first_occupy,0) = 0');
  if (keyword) {
    // 老数据：阵容明细整份存在 attack_hero/defend_hero 的 JSON 文本里，按子串命中。
    // 代号化后这两列是 BLOB（SQL LIKE 搜不到），改走明文索引列 hero_names；
    // 两个条件都留着，迁移前后都能搜。
    conditions.push(`(attack_name LIKE ? OR defend_name LIKE ?
        OR IFNULL(hero_names, '') LIKE ? OR IFNULL(attack_hero, '') LIKE ? OR IFNULL(defend_hero, '') LIKE ?)`);
    const like = '%' + keyword + '%';
    params.push(like, like, like, like, like);
  }
  if (result !== '' && result !== null && result !== undefined) {
    conditions.push('result = ?');
    params.push(Number(result));
  }
  // 只要「带完整双方武将明细」的战报：战报分析与实报比对都需要它才能重跑
  if (o.ready) {
    conditions.push("IFNULL(attack_hero,'') <> '' AND IFNULL(defend_hero,'') <> ''");
  }
  // 分组筛选：按攻守双方任一命中（战报里存的是玩家名，分组要靠成员索引）
  const gidx = memberGroupIndex(o.allianceId);
  const gameSel = Array.isArray(o.gameGroups) ? o.gameGroups.map(String).filter(Boolean) : [];
  const webSel = Array.isArray(o.webGroups) ? o.webGroups.map(String).filter(Boolean) : [];
  if (gameSel.length || webSel.length) {
    const names = [...new Set([...gidx.game.keys(), ...gidx.web.keys()])];
    const hitNames = names.filter(n => {
      const g = gidx.game.get(n) || '';
      const w = gidx.web.get(n) || [];
      if (gameSel.length && !gameSel.includes(g)) return false;
      if (webSel.length && !webSel.some(x => w.includes(x))) return false;
      return true;
    });
    if (!hitNames.length) {
      conditions.push('1 = 0');
    } else {
      // 攻守两侧各占一组占位符，参数个数必须与 ? 一一对应
      const m1 = hitNames.map(() => '?').join(',');
      const m2 = hitNames.map(() => '?').join(',');
      conditions.push(`(attack_name IN (${m1}) OR defend_name IN (${m2}))`);
      params.push(...hitNames, ...hitNames);
    }
  }
  return { where: conditions.length ? 'WHERE ' + conditions.join(' AND ') : '', params };
}

// 战报筛选条件构造器（导出给战报删除接口复用，保证删除与列表口径一致）
exports.buildBattleOtherWhere = buildBattleOtherWhere;
// 看板下钻等新模块要复用「我方判定 / 胜负判定 / 兵力损失」这几组口径，
// 必须和 exchange、frontline 用的是同一套实现，不能各写一份
exports.ourSideOf = ourSideOf;
exports.outcomeOf = outcomeOf;
exports.sideLossOf = sideLossOf;
exports.allianceUnionName = allianceUnionName;

/**
 * 从同盟战报推导沙盘地块（幂等）。
 *
 * 沙盘不是手点出来的标记，是战报的另一种视图：占领战报带坐标
 * （battle_extra.wid = x*10000 + y），攻方同盟在沙盘同盟列表里 → 这格归它。
 * 所以只要有战报就有沙盘，打开页面自动算，不用等新战报，也不用点按钮。
 * 返回本次落格数；沙盘不存在返回 -1。
 */
exports.syncSandboxTiles = (sandboxId) => {
  const s = get('SELECT * FROM sandboxes WHERE id = ?', Number(sandboxId) || 0);
  if (!s) return -1;
  const allies = all('SELECT * FROM sandbox_allies WHERE sandbox_id = ?', s.id);
  const nameSet = new Map(allies.map(a => [a.name, a]));
  const reports = all(`SELECT * FROM battle_report_other
    WHERE result IN (2,3,18) AND x_coord IS NOT NULL AND y_coord IS NOT NULL
    ORDER BY id DESC LIMIT 2000`);
  let assigned = 0;
  for (const r of reports) {
    const owner = nameSet.get(r.attack_union_name || '');
    if (!owner) continue;
    const x = Number(r.x_coord), y = Number(r.y_coord);
    if (x < s.min_x || x > s.max_x || y < s.min_y || y > s.max_y) continue;
    run(`INSERT INTO sandbox_tiles (sandbox_id,x,y,owner_name,label,battle_id,updated_at) VALUES (?,?,?,?,?,?,datetime('now','localtime'))
         ON CONFLICT(sandbox_id,x,y) DO UPDATE SET owner_name=excluded.owner_name,battle_id=excluded.battle_id,updated_at=excluded.updated_at`,
      s.id, x, y, owner.name, r.wid_name || '', r.id);
    assigned += 1;
  }
  // 水位：记到当前最大战报 id，下次没有新战报就跳过重算
  const top = get('SELECT MAX(id) AS m FROM battle_report_other');
  run(`UPDATE sandboxes SET last_sync_battle_id = ?, last_sync_at = datetime('now','localtime') WHERE id = ?`,
    Number((top && top.m) || 0), s.id);
  return assigned;
};

exports.getBattleOtherPage = (keyword, result, page, size, opts) => {
  const o = opts || {};
  const offset = page * size;
  const { where, params } = buildBattleOtherWhere(keyword, result, o);
  const totalRow = get(`SELECT COUNT(*) AS total FROM battle_report_other ${where}`, params);
  // 按战斗时间倒序，页面上的时间才是一条条递减的
  const list = all(`SELECT * FROM battle_report_other ${where}
     ORDER BY IFNULL(time_str,'') DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, size, offset]);
  const totalElements = totalRow.total;
  const totalPages = Math.ceil(totalElements / size);
  return {
    content: list.map(withHeroInfo),
    totalPages,
    totalElements,
    number: page,
    size
  };
};

/** 同盟战报整体交换比聚合（对全部匹配战报统计，不受分页影响） */
exports.getBattleOtherSummary = (keyword, result, opts) => {
  const o = opts || {};
  const { where, params } = buildBattleOtherWhere(keyword, result, o);
  const rows = all(`SELECT attack_union_name, defend_union_name, attack_hp, attack_now,
      defend_hp, defend_now, result, is_ai FROM battle_report_other ${where}`, params);
  const u = o.ourUnion || ourSideInfo().unionName;
  let win = 0, lose = 0, draw = 0, ourLost = 0, enemyLost = 0, noLoss = 0, pvp = 0;
  for (const r of rows) {
    const e = reportExchange(r, u);
    if (e.outcome === 'win') win++; else if (e.outcome === 'lose') lose++; else if (e.outcome === 'draw') draw++;
    ourLost += e.ourLost;
    enemyLost += e.enemyLost;
    if (e.troopExchange === null || e.troopExchange === undefined) noLoss++;
    if (e.isPvp) pvp++;
  }
  const battles = rows.length;
  return {
    battles,
    win,
    lose,
    draw,
    pvp,
    ourLost,
    enemyLost,
    noLoss,
    troopExchange: ourLost > 0 ? Math.round((enemyLost / ourLost) * 100) / 100 : (enemyLost > 0 ? null : 0),
    winExchange: lose > 0 ? Math.round((win / lose) * 100) / 100 : null
  };
};

// ===================== 交换比（兵力 / 胜率） =====================
// 兵力交换比 = 敌方损失兵力 / 我方损失兵力
// 胜率交换比 = 我方胜场 / 我方负场
// 全部以「我方同盟」视角计算：我们的同盟名出现在攻击方或防守方，即判定为我方所在一侧。

function sideLossOf(r, side) {
  if (side === 'attack') return Math.max(0, (Number(r.attack_hp) || 0) - (Number(r.attack_now) || 0));
  return Math.max(0, (Number(r.defend_hp) || 0) - (Number(r.defend_now) || 0));
}

function ourSideOf(r, ourUnion) {
  const u = String(ourUnion || '').trim();
  if (!u) return null;
  // 【2026-12-03】以前是 === 硬比字符串：盟名带「丨｜·」装饰符或写法不一致时，
  // 我方战报被判成「不涉及我方」，统计把自家损失算进敌方。统一走归一化判定。
  if (unionName.same(r.attack_union_name, u)) return 'attack';
  if (unionName.same(r.defend_union_name, u)) return 'defend';
  return null; // 该战报不涉及我方同盟
}

/** 单条战报：以 ourUnion 视角给出我方/敌方损失、胜负、兵力交换比 */
function reportExchange(r, ourUnion) {
  let ourSide = ourSideOf(r, ourUnion);
  if (ourSide === null) ourSide = 'attack'; // 兜底：攻方视角
  const ourLost = sideLossOf(r, ourSide);
  const enemyLost = sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
  const outcome = outcomeOf(Number(r.result), ourSide);
  let troopExchange = 0;
  if (ourLost <= 0) troopExchange = enemyLost > 0 ? null : 0; // 我方无损 => 交换比无上限，用 null 表示
  else troopExchange = enemyLost / ourLost;
  return {
    ourSide,
    ourLost,
    enemyLost,
    outcome,                 // win / lose / draw / null
    troopExchange,           // 兵力交换比 = 敌损 / 我损
    isPvp: (Number(r.is_ai) || 0) === 0 && !!(r.attack_union_name || '').trim() && !!(r.defend_union_name || '').trim()
  };
}

/** 给战报列表逐条附加 exchange 字段（ourUnion 留空则按数据端自身同盟判定） */
exports.attachExchange = (list, ourUnion) => {
  const u = ourUnion || ourSideInfo().unionName;
  return (list || []).map(r => {
    const e = reportExchange(r, u);
    return Object.assign({}, r, { exchange: e });
  });
};

function dayStartStr(d) {
  const x = d || new Date();
  const p = n => String(n).padStart(2, '0');
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} 00:00:00`;
}
function weekStartStr(d) {
  const x = d || new Date();
  const day = x.getDay();              // 0=周日 .. 6=周六
  const diff = (day === 0 ? -6 : 1 - day); // 回退到本周一
  const mon = new Date(x);
  mon.setDate(x.getDate() + diff);
  return dayStartStr(mon);
}
/** 赛季起点：管理工具里配置的赛季起始日，取不到就用最早的战报时间 */
function seasonStartStr() {
  try {
    const cfg = get("SELECT value FROM site_settings WHERE key = 'seasonStart'");
    if (cfg && cfg.value) {
      const v = String(cfg.value).replace(/"/g, '').trim().slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v + ' 00:00:00';
    }
  } catch (e) { /* site_settings 可能还没建 */ }
  const d = get('SELECT MIN(time_str) AS t FROM battle_report_other');
  if (d && d.t) return String(d.t).slice(0, 10) + ' 00:00:00';
  return '0000-01-01 00:00:00';
}

/** 把胜率/兵力累计换算成三档交换比窗口 */
function exchangeWindows(winBucket, lossBucket) {
  const out = {};
  for (const w of ['day', 'week', 'season']) {
    const wb = winBucket && winBucket[w] ? winBucket[w] : { w: 0, l: 0 };
    const lb = lossBucket && lossBucket[w] ? lossBucket[w] : { our: 0, enemy: 0 };
    const battles = wb.w + wb.l;
    out[w] = {
      battles,
      win: wb.w,
      lose: wb.l,
      winExchange: wb.l > 0 ? Math.round((wb.w / wb.l) * 100) / 100 : (wb.w > 0 ? null : null),
      troopExchange: lb.our > 0 ? Math.round((lb.enemy / lb.our) * 100) / 100 : (lb.enemy > 0 ? null : 0),
      ourLost: lb.our,
      enemyLost: lb.enemy
    };
  }
  return out;
}
exports.exchangeWindows = exchangeWindows;

function blankAgg() {
  const zero = () => ({ battles: 0, win: 0, lose: 0, draw: 0, ourLost: 0, enemyLost: 0 });
  return { all: zero(), atk: zero(), def: zero() };
}
function acc(agg, ourSide, outcome, ourLost, enemyLost) {
  const buckets = [agg.all, ourSide === 'attack' ? agg.atk : agg.def];
  for (const a of buckets) {
    a.battles++;
    if (outcome === 'win') a.win++;
    else if (outcome === 'lose') a.lose++;
    else if (outcome === 'draw') a.draw++;
    a.ourLost += ourLost;
    a.enemyLost += enemyLost;
  }
}
function finalAgg(agg) {
  const ex = (n, d) => (d > 0 ? Math.round((n / d) * 100) / 100 : null);
  const rate = a => (a.battles ? Math.round((a.win / a.battles) * 1000) / 10 : 0);
  const drawRate = a => (a.battles ? Math.round((a.draw / a.battles) * 1000) / 10 : 0);
  const pack = a => ({
    battles: a.battles, win: a.win, lose: a.lose, draw: a.draw,
    winRate: rate(a), drawRate: drawRate(a),
    winExchange: ex(a.win, a.lose),          // 胜率交换比 = 胜 / 负
    troopExchange: ex(a.enemyLost, a.ourLost), // 兵力交换比 = 敌损 / 我损
    ourLostSum: a.ourLost, enemyLostSum: a.enemyLost
  });
  return { all: pack(agg.all), attack: pack(agg.atk), defend: pack(agg.def) };
}

function resolvePlayerName(roleKey) {
  const k = String(roleKey || '').trim();
  if (!k) return '';
  const byKey = get('SELECT role_name FROM player_team WHERE role_key = ? LIMIT 1', k);
  if (byKey && byKey.role_name) return byKey.role_name;
  return k; // 直接当玩家名用
}

/** 个人 / 队伍交换比：以该玩家参战视角，统计 day / week / season 三档 */
exports.getRoleExchange = (roleKey) => {
  const name = resolvePlayerName(roleKey);
  if (!name) return null;
  const rows = all(`SELECT * FROM battle_report_other
      WHERE (attack_name = ? OR defend_name = ?) AND IFNULL(is_city,0) = 0`, name, name);
  const wins = { day: dayStartStr(), week: weekStartStr(), season: '0000-01-01 00:00:00' };
  const aggs = { day: blankAgg(), week: blankAgg(), season: blankAgg() };
  for (const r of rows) {
    const ourSide = (r.attack_name || '') === name ? 'attack' : 'defend';
    const ourLost = sideLossOf(r, ourSide);
    const enemyLost = sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
    const outcome = outcomeOf(Number(r.result), ourSide);
    if (!outcome) continue;
    const ts = r.time_str || '';
    for (const w of ['day', 'week', 'season']) {
      if (ts >= wins[w]) acc(aggs[w], ourSide, outcome, ourLost, enemyLost);
    }
  }
  const windows = {};
  for (const w of ['day', 'week', 'season']) windows[w] = finalAgg(aggs[w]);
  return { roleName: name, windows };
};

/** 该同盟名是否出现在战报里。
 *  【2026-12-02 审计 M3】以前只按名字判，跨服同名盟（不同服的「天上人间」）会互相
 *  「出现」，进而把错的盟名当成我方。现在多一步：名字必须是**本盟登记过的**
 *  （站内名 / 游戏盟名 / 绑定声明 / 该 union_id 且同区服的 game_union_info），
 *  拿 aid 时才能真正保证「同名不同服」不会被认成自己。 */
function unionInReports(u, aid) {
  if (!u) return false;
  const name = String(u).trim();
  const id = Number(aid) || 0;
  if (id) {
    const own = new Set();
    const put = (v) => { const t = String(v == null ? '' : v).trim(); if (t) own.add(t); };
    try {
      const al = get('SELECT name, game_union_name, union_id FROM alliances WHERE id = ?', id);
      if (al) {
        put(al.name); put(al.game_union_name);
        const uid = Number(al.union_id) || 0;
        if (uid) {
          // 只取「同区服」的那一行，避免撞号把别服盟名带进来
          const rows = all(`SELECT union_name, zone_key, service_id, server_name FROM game_union_info
             WHERE union_id = ? ORDER BY updated_at DESC`, uid) || [];
          const zs = all('SELECT server_name, service_id FROM user_alliance_bindings WHERE alliance_id = ?', id) || [];
          const zones = zs.map(z => String(z.server_name || z.service_id || '').trim()).filter(Boolean);
          rows.forEach(r => {
            if (!zones.length) return;
            const rz = String(r.server_name || r.service_id || r.zone_key || '').trim();
            if (rz && zones.some(z => rz === z || rz.includes(z) || z.includes(rz))) put(r.union_name);
          });
        }
      }
      const binds = all('SELECT union_name FROM user_alliance_bindings WHERE alliance_id = ?', id) || [];
      binds.forEach(b => put(b.union_name));
    } catch (e) { /* 老库缺列：退回纯名字匹配 */ }
    if (own.size && !own.has(name)) return false;
  }
  return !!get(`SELECT 1 AS x FROM battle_report_other
      WHERE attack_union_name = ? OR defend_union_name = ? LIMIT 1`, name, name);
}

/** 取「我方」在战报里的真实同盟名。
    系统同盟表里的名字是「同盟管理工具」建的组织，和战报里用的游戏同盟名
    未必一致；系统名在战报里找不到时，退回数据端主公簿的同盟名。 */
function allianceUnionName(aid) {
  const al = get('SELECT id, name, game_union_name FROM alliances WHERE id = ?', Number(aid));
  if (!al) return null;
  const name = String(al.name || '').trim();
  const gname = String(al.game_union_name || '').trim();
  // 【2026-12-04】只认**本盟自己登记的名字**，绝不回退到「全局最近抓到的盟」。
  // 旧逻辑第三步是 `ourSideInfo().unionName`（全局主库 role 表），只要那个名字在本盟
  // 战报里出现过就采信 —— 26 与 22 交战时战报里满是「倾丨天上人间」，于是本盟的
  // 「我方同盟」变成了天上人间，界面就短暂显示「我是天上人间的人」。
  // 战报里出现 ≠ 我方。这里宁可返回 null 让上层走「未知」，也不猜。
  if (name && unionInReports(name, aid)) return name;
  if (gname && unionInReports(gname, aid)) return gname;
  return name || gname || null;
}

/** 全盟总体交换比（仅统计玩家对战：双方均为玩家同盟、排除守军/攻城） */
exports.getAllianceExchange = (aid) => {
  const al = get('SELECT id, name FROM alliances WHERE id = ?', Number(aid));
  if (!al) return null;
  const union = allianceUnionName(aid);
  if (!union) return null;
  const rows = all(`SELECT * FROM battle_report_other
      WHERE IFNULL(is_ai,0) = 0 AND IFNULL(is_city,0) = 0
        AND attack_union_name <> '' AND defend_union_name <> ''
        AND ((attack_union_name = ? AND defend_union_name <> ?)
             OR (defend_union_name = ? AND attack_union_name <> ?))`,
    union, union, union, union);
  // 赛季窗口用配置好的赛季起点（site_settings.seasonStart）
  const wins = { day: dayStartStr(), week: weekStartStr(), season: seasonStartStr() };
  const aggs = { day: blankAgg(), week: blankAgg(), season: blankAgg() };
  for (const r of rows) {
    const ourSide = ourSideOf(r, union);
    if (!ourSide) continue;
    const ourLost = sideLossOf(r, ourSide);
    const enemyLost = sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
    const outcome = outcomeOf(Number(r.result), ourSide);
    if (!outcome) continue;
    const ts = r.time_str || '';
    for (const w of ['day', 'week', 'season']) {
      if (ts >= wins[w]) acc(aggs[w], ourSide, outcome, ourLost, enemyLost);
    }
  }
  const windows = {};
  for (const w of ['day', 'week', 'season']) windows[w] = finalAgg(aggs[w]);
  return { allianceName: union, windows };
};

/** 单个成员的赛季交换比（胜率 + 兵力）。
    口径与全盟一致：只统计玩家对战（双方同盟名非空且不同），赛季起点取 site_settings。 */
exports.getMemberSeasonExchange = (memberName) => {
  const name = String(memberName || '').trim();
  if (!name) return null;
  const rows = all(`SELECT * FROM battle_report_other
      WHERE (attack_name = ? OR defend_name = ?)
        AND IFNULL(is_ai,0) = 0 AND IFNULL(is_city,0) = 0`,
    name, name);
  const season = seasonStartStr();
  const agg = blankAgg();
  for (const r of rows) {
    const myUnion = (r.attack_name || '') === name ? (r.attack_union_name || '') : (r.defend_union_name || '');
    const otherUnion = (r.attack_name || '') === name ? (r.defend_union_name || '') : (r.attack_union_name || '');
    if (!myUnion || !otherUnion || myUnion === otherUnion) continue;
    const ourSide = (r.attack_name || '') === name ? 'attack' : 'defend';
    const outcome = outcomeOf(Number(r.result), ourSide);
    if (!outcome) continue;
    if (String(r.time_str || '') < season) continue;
    const ourLost = sideLossOf(r, ourSide);
    const enemyLost = sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
    acc(agg, ourSide, outcome, ourLost, enemyLost);
  }
  const packed = finalAgg(agg).all;
  return {
    memberName: name,
    battles: packed.battles,
    win: packed.win,
    lose: packed.lose,
    winExchange: packed.winExchange,
    troopExchange: packed.troopExchange,
    ourLost: packed.ourLostSum,
    enemyLost: packed.enemyLostSum
  };
};

/** 沙盘战线汇报：今日我方在该区域内打掉/丢失的土地数 */
exports.getFrontline = (aid, date, range) => {
  const union = allianceUnionName(aid) || '';
  const day = String(date || '').trim();
  const start = day ? day + ' 00:00:00' : dayStartStr();
  const end = day ? day + ' 23:59:59' : start.replace('00:00:00', '23:59:59');
  const cp = [];
  let coordCond = '';
  if (range && range.minX != null) {
    const loX = Number(range.minX), hiX = Number(range.maxX);
    const loY = Number(range.minY), hiY = Number(range.maxY);
    // 全图范围时把「没有坐标的战报」也算进来，否则默认视野会统计不到任何东西；
    // 一旦缩小到具体区域，就严格按坐标过滤。
    const wholeMap = loX <= 1 && loY <= 1 && hiX >= 1501 && hiY >= 1501;
    if (wholeMap) {
      coordCond = ' AND (IFNULL(x_coord,0) = 0 OR (x_coord >= ? AND x_coord <= ? AND y_coord >= ? AND y_coord <= ?))';
    } else {
      coordCond = ' AND x_coord >= ? AND x_coord <= ? AND y_coord >= ? AND y_coord <= ?';
    }
    cp.push(loX, hiX, loY, hiY);
  }
  const rows = all(`SELECT * FROM battle_report_other
      WHERE IFNULL(time_str,'') >= ? AND IFNULL(time_str,'') <= ? ${coordCond}`,
    start, end, ...cp);
  let conquered = 0, lost = 0, conqueredEnemyLost = 0, lostOurLost = 0, attacks = 0, defends = 0;
  for (const r of rows) {
    const ourSide = union ? ourSideOf(r, union) : null;
    if (!ourSide) continue;
    const ourLost = sideLossOf(r, ourSide);
    const enemyLost = sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
    const outcome = outcomeOf(Number(r.result), ourSide);
    if (ourSide === 'attack') {
      attacks++;
      if (outcome === 'win') { conquered++; conqueredEnemyLost += enemyLost; }
    } else {
      defends++;
      if (outcome === 'lose') { lost++; lostOurLost += ourLost; }
    }
  }
  return {
    date: day || start.slice(0, 10),
    allianceName: union,
    conquered, lost,                 // 打掉 / 丢失 的土地数
    conqueredEnemyLost, lostOurLost, // 附带：歼灭敌军 / 自身折损 兵力
    attacks, defends,
    hasRange: !!range
  };
};

exports.getBattleOtherById = (id) => {
  const row = get('SELECT * FROM battle_report_other WHERE id = ?', Number(id) || 0);
  return row ? withHeroInfo(row) : null;
};

const LINEUP_BASE_WHERE = [
  'IFNULL(attack_hp,0) >= 10000',
  'IFNULL(defend_hp,0) >= 10000',
  'IFNULL(is_city,0) = 0',
  'IFNULL(is_ai,0) = 0',
  'IFNULL(first_occupy,0) = 0'
];

// 阵容对位只取野外玩家对战；夜间/攻城样本默认剔除，口径在接口层明示
exports.getLineupBattleRows = (opts) => {
  const o = opts || {};
  const where = LINEUP_BASE_WHERE.slice();
  const params = [];
  if (o.dateFrom) { where.push('IFNULL(time_str,\'\') >= ?'); params.push(String(o.dateFrom) + ' 00:00:00'); }
  if (o.dateTo) { where.push('IFNULL(time_str,\'\') <= ?'); params.push(String(o.dateTo) + ' 23:59:59'); }
  if (o.ourAlliance) {
    where.push('(IFNULL(attack_union_name,\'\') = ? OR IFNULL(defend_union_name,\'\') = ?)');
    params.push(o.ourAlliance, o.ourAlliance);
  }
  if (o.enemyAlliance) {
    where.push('(IFNULL(attack_union_name,\'\') = ? OR IFNULL(defend_union_name,\'\') = ?)');
    params.push(o.enemyAlliance, o.enemyAlliance);
  }
  if (!o.includeSiege) {
    for (const kw of ['城', '关卡', '要塞', '码头', '军砦']) {
      where.push('IFNULL(wid_name,\'\') NOT LIKE ?');
      params.push('%' + kw + '%');
    }
  }
  return all(`SELECT * FROM battle_report_other WHERE ${where.join(' AND ')}
    ORDER BY IFNULL(time_str,'') DESC, id DESC`, params).map(withHeroInfo);
};

exports.getLineupFacets = () => {
  const rows = all(`SELECT attack_union_name AS a, defend_union_name AS d, time_str AS t,
      attack_hp, defend_hp, is_city, is_ai, first_occupy
    FROM battle_report_other WHERE ${LINEUP_BASE_WHERE.join(' AND ')}`);
  const unions = new Map();
  let minTime = '', maxTime = '';
  for (const r of rows) {
    for (const name of [r.a, r.d]) {
      if (!name) continue;
      unions.set(name, (unions.get(name) || 0) + 1);
    }
    const t = String(r.t || '');
    if (t && (!minTime || t < minTime)) minTime = t;
    if (t && t > maxTime) maxTime = t;
  }
  return {
    total: rows.length,
    minTime,
    maxTime,
    alliances: [...unions.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
  };
};

// 候选池：队伍库里的真实队伍，按同盟名过滤；调用方再去重、按阵容签名归并
exports.getLineupCandidateRows = (alliance) => {
  const where = [];
  const params = [];
  if (alliance) { where.push('alliance_name = ?'); params.push(String(alliance)); }
  return all(`SELECT * FROM player_team ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY update_time DESC, id DESC LIMIT 4000`, params);
};

// 模拟器队伍存档：用户自己的队伍优先进入候选池，形成「存档 → 推荐 → 回填」闭环
exports.getSavedTeamCandidateRows = (userId) => {
  const id = Number(userId) || 0;
  if (!id) return [];
  return all(`SELECT * FROM sim_team_archives
    WHERE user_id = ? AND IFNULL(heroes,'') NOT IN ('', '[]')
    ORDER BY updated_at DESC, id DESC LIMIT 200`, id);
};

exports.insertLineupRecommendation = (rec) => {
  const r = rec || {};
  run(`INSERT INTO lineup_recommendations
    (user_id, created_at, enemy_key, enemy_name, enemy_alliance, our_key, our_name, our_alliance, runs,
     sim_win, sim_draw, sim_lose, sim_score, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    Number(r.userId) || 0, r.createdAt || new Date().toISOString().replace('T', ' ').slice(0, 19),
    r.enemyKey || null, r.enemyName || null, r.enemyAlliance || null,
    r.ourKey || null, r.ourName || null, r.ourAlliance || null,
    Number(r.runs) || 0, Number(r.simWin) || 0, Number(r.simDraw) || 0, Number(r.simLose) || 0,
    Number(r.simScore) || 0, 'pending');
  return lastInsertRowid();
};

exports.updateLineupRecommendationObserved = (id, obs) => {
  const o = obs || {};
  run(`UPDATE lineup_recommendations SET observed_battles = ?, observed_win = ?,
      observed_draw = ?, observed_lose = ?, status = ?, verified_at = ? WHERE id = ?`,
    Number(o.battles) || 0, Number(o.win) || 0, Number(o.draw) || 0, Number(o.lose) || 0,
    o.status || 'pending', o.verifiedAt || new Date().toISOString().replace('T', ' ').slice(0, 19),
    Number(id));
};

exports.listLineupRecommendations = (userId, limit) => {
  return all(`SELECT * FROM lineup_recommendations WHERE user_id = ?
    ORDER BY id DESC LIMIT ?`, Number(userId) || 0, Math.max(1, Math.min(100, Number(limit) || 30)));
};

exports.getAllLineupRecommendations = (limit) => {
  return all('SELECT * FROM lineup_recommendations ORDER BY id DESC LIMIT ?',
    Math.max(1, Math.min(500, Number(limit) || 200)));
};

// 战报里的武将明细存在 JSON 字符串里，接口按前端要的字段名展开。
// 【代号化】转码脚本跑完后这一列会是 BLOB(Uint8Array)，这里统一解码；
// 老数据仍是 JSON 文本，decodeIfEncoded 会原样 JSON.parse，前端零感知。
function parseHeroJson(text) {
  if (!text) return [];
  try {
    // 懒加载：hero_codec 会 require('./db')，顶层 require 会形成循环依赖
    const parsed = require('./hero_codec').decodeIfEncoded(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function withHeroInfo(row) {
  const out = Object.assign({}, row);
  out.attackHeroInfo = parseHeroJson(row.attack_hero);
  out.defendHeroInfo = parseHeroJson(row.defend_hero);
  out.allExp = row.all_exp || null;
  out.mvpSvpPos = row.mvp_svp_pos || null;
  out.battleExtra = bec.decode(row.battle_extra);
  delete out.attack_hero;
  delete out.defend_hero;
  return out;
}

function parseJsonObject(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

// 武勋和场景字段都塞进 battle_extra，避免每加一个字段就补一次列
function buildBattleExtra(data) {
  // battleExtra 可能是对象，也可能是客户端序列化好的 JSON 字符串。
  // 🔴 不能直接 Object.assign({}, str)：字符串会被拆成 {0:'{',1:'"'} 这种
  // 字符下标对象再存库，把整列数据弄坏（2026-11-28 自测抓到）。
  let src = data.battleExtra || data.battle_extra || null;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch (_) { src = null; }
  }
  const extra = (src && typeof src === 'object' && !Buffer.isBuffer(src))
    ? Object.assign({}, src) : {};
  if (data.attackMerit != null) extra.attackMerit = data.attackMerit;
  if (data.defendMerit != null) extra.defendMerit = data.defendMerit;
  // 存成 "H[值,值,...]" 的位置代号（见 battle_extra_codec.js）：
  // 键名占这段文本 75%，换成下标后单行 252B→92B；遇到未登记的新字段自动退回 JSON。
  return Object.keys(extra).length ? bec.encode(extra) : null;
}

/**
 * wid → [x, y]。wid 是「地格编号」，规律为 x * 10000 + y（例：9470358 → 947,358）。
 *
 * 🔴 数据端上报的战报里 x/y 从来是空的，坐标只藏在 battle_extra.wid 里。
 * 实测校准：白帝 529 场全部反解到同一格 (947,358)；秭归要塞 199 场落在
 * x 949~953 / y 355~362 的 5×8 要塞占地内；与行军表 march_point 精确重合 3 格。
 *
 * 与 march_fp.js 的 widToCoord() 同一口径；这里不能 require 它，会形成循环依赖。
 */
function widToXY(wid) {
  const n = Number(wid);
  if (!n || !isFinite(n) || n < 10001) return null;
  const x = Math.floor(n / 10000);
  const y = n % 10000;
  if (!x || !y) return null;
  return [x, y];
}

/**
 * 取战报坐标：优先用上报里显式的 x/y，缺了再从 battle_extra.wid 反解。
 * 不改 battle_extra 本身，wid 原样保留（指纹对齐还要用）。
 */
function pickCoord(data, extra) {
  let x = data.x != null ? Number(data.x) : (data.xCoord != null ? Number(data.xCoord) : null);
  let y = data.y != null ? Number(data.y) : (data.yCoord != null ? Number(data.yCoord) : null);
  if ((x == null || y == null) && extra) {
    try {
      const ex = bec.decode(extra) || {};
      const xy = widToXY(ex.wid);
      if (xy) {
        if (x == null) x = xy[0];
        if (y == null) y = xy[1];
      }
    } catch (e) { /* battle_extra 解析不出来就跳过 */ }
  }
  return [Number.isFinite(x) ? x : null, Number.isFinite(y) ? y : null];
}

exports.insertBattleOther = (data) => {
  const attackName = data.attackName || data.attack_name || null;
  const defendName = data.defendName || data.defend_name || null;
  const timeStr = data.timeStr || data.time_str || null;
  const flag = (v) => (Number(v) === 1 ? 1 : 0);
  // 坐标：显式上报的 x/y 优先，缺了从 battle_extra.wid 反解（见 pickCoord 注释）
  const extraJson = buildBattleExtra(data);
  const [coordX, coordY] = pickCoord(data, extraJson);
  const battleId = (data.battleId || data.battle_id) ? String(data.battleId || data.battle_id) : '';
  const heroVal = (a, b) => (a != null
    ? (typeof a === 'string' ? a : JSON.stringify(a))
    : (b != null ? JSON.stringify(b) : null));
  const atkHero = heroVal(data.attackHero, data.attackHeroInfo);
  const defHero = heroVal(data.defendHero, data.defendHeroInfo);
  // 武将明文索引：代号化后大 JSON 变成 BLOB，SQL 里搜不到武将名，靠这列补上。
  const heroNames = (() => {
    const names = [];
    for (const v of [atkHero, defHero]) {
      for (const h of parseHeroJson(v)) {
        if (h && h.name) names.push(String(h.name));
      }
    }
    return names.length ? [...new Set(names)].join('|') : null;
  })();

  // 【同步层 v2】不再整行 DELETE + INSERT：那会用后上传的残缺行覆盖先上传的完整行。
  // 统一走字段级 mergeUpsert —— 旧空新非空补齐、两边都有值取更新的一份、无变化不写不发号。
  // 业务键优先用游戏自带的 battleId（同秒集火也不会互相覆盖）；老数据没有编号时
  // 退回「攻方+守方+秒级时间」，并在有编号时先尝试「认领」那条无编号历史行。
  const row = {
    battle_id: battleId || null,
    attack_name: attackName,
    defend_name: defendName,
    result: data.result || 0,
    result_str: data.resultStr || data.result_str || null,
    time_str: timeStr,
    wid_name: data.widName || data.wid_name || null,
    attack_hp: data.attackHp != null ? data.attackHp : (data.attack_hp || 0),
    attack_now: data.attackNow != null ? data.attackNow : (data.attack_now || 0),
    attack_union_name: data.attackUnionName || data.attack_union_name || null,
    defend_hp: data.defendHp != null ? data.defendHp : (data.defend_hp || 0),
    defend_now: data.defendNow != null ? data.defendNow : (data.defend_now || 0),
    defend_union_name: data.defendUnionName || data.defend_union_name || null,
    attack_hero: atkHero,
    defend_hero: defHero,
    hero_names: heroNames,
    all_exp: data.allExp || data.all_exp || null,
    mvp_svp_pos: data.mvpSvpPos || data.mvp_svp_pos || null,
    x_coord: coordX,
    y_coord: coordY,
    battle_extra: extraJson,
    is_city: flag(data.isCity != null ? data.isCity : data.is_city),
    is_ai: flag(data.isAi != null ? data.isAi : data.is_ai),
    first_occupy: flag(data.firstOccupy != null ? data.firstOccupy : data.first_occupy),
    // 【2026-11-28】谁抓的：战报本身是同盟共享数据，这一列只用于追责/审计，读时不参与过滤。
    owner_uid: Number(data.ownerUid || data.owner_uid) || null
  };
  const opts = {
    sourceClient: data.sourceClient || data.source_client || 'ws',
    updatedAt: data.updatedAt || data.updated_at || null,
    // 批量 push 会在事务外一次性预分配号，避免事务里跨主库/同盟库写
    seq: data.__syncSeq != null ? Number(data.__syncSeq) : undefined
  };
  if (battleId) {
    opts.fallbackKeys = ['attack_name', 'defend_name', 'time_str'];
    opts.fallbackWhere = "IFNULL(battle_id,'') = ''";
  } else {
    // 没有 battleId 时整条键就是旧三元组，且只认领同样没有编号的行
    opts.keys = ['attack_name', 'defend_name', 'time_str'];
    delete row.battle_id;
  }
  const r = mergeUpsert('battle_report_other', row, opts);
  // replaced=true 表示「库里原本就有这条」（覆盖/合并），false 表示真正新增。
  // server.js 据此打「新增 X / 覆盖 Y」日志，全是覆盖说明这一页之前抓过。
  return { id: r.id, battleId: battleId || null, replaced: r.action !== 'insert', action: r.action };
};

// ---------- 屏幕识别上报（出征 / 驻守 / 敌方目击） ----------

function intOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

exports.insertPcapAction = (data, clientId) => {
  const d = data || {};
  const heros = Array.isArray(d.heros) ? d.heros : [];
  if (!heros.length) return 0;
  const teamKey = heros.map(h => (h && h.name) || '?').join('/');
  const x = intOrNull(d.x);
  const y = intOrNull(d.y);
  const arrive = String(d.arriveClock || '');
  // 同一支部队打同一块地、到达时刻相同 = 同一条指令（多个数据端会重复上报）
  const dup = get(`SELECT id FROM pcap_action
     WHERE IFNULL(action,'') = ? AND IFNULL(x_coord,-1) = ? AND IFNULL(y_coord,-1) = ?
       AND IFNULL(team_key,'') = ? AND IFNULL(arrive_clock,'') = ?`,
    d.action || '', x === null ? -1 : x, y === null ? -1 : y, teamKey, arrive);
  if (dup) {
    // 多端重复上报：时间/客户端取最新的，识别到的补充字段只在原来为空时填上
    run(`UPDATE pcap_action SET time_str = ?, source_client = ?,
        land_name = IFNULL(land_name, ?), garrison_level = IFNULL(garrison_level, ?),
        garrison_count = IFNULL(garrison_count, ?), total_troops = IFNULL(total_troops, ?),
        arrive_time = IFNULL(arrive_time, ?), march_distance = IFNULL(march_distance, ?),
        enemy_troops = IFNULL(enemy_troops, ?) WHERE id = ?`,
      d.timeStr || null, clientId || null, d.landName || null, intOrNull(d.garrisonLevel),
      intOrNull(d.garrisonTroops), intOrNull(d.totalTroops), d.arriveTime || null,
      numOrNull(d.marchDistance),
      intOrNull(d.enemyTroops), dup.id);
    return 0;
  }
  run(`INSERT INTO pcap_action
    (action, x_coord, y_coord, land_level, land_kind, land_name, garrison_level, garrison_count,
     team_key, heros, troop, total_troops, arrive_clock, arrive_time, march_seconds,
     march_distance, enemy_troops, time_str, snap_date, source_client)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    d.action || null, x, y, intOrNull(d.landLevel), d.landKind || null, d.landName || null,
    intOrNull(d.garrisonLevel), intOrNull(d.garrisonTroops), teamKey,
    JSON.stringify(heros), d.troop || null, intOrNull(d.totalTroops),
    arrive || null, d.arriveTime || null, intOrNull(d.marchSeconds),
    numOrNull(d.marchDistance),
    intOrNull(d.enemyTroops),
    d.timeStr || null, d.snapDate || null, clientId || null);
  return 1;
};

/**
 * 记录一条「实测行军速度」：5028 反推出来的「距离(格) ÷ 总耗时(秒)」。
 * geo.js 的 learnedSpeed() 会读这张表，把排表估时从经验值校准成实测口径。
 * 去重：同一支队（march_id）同一条路线（起点→终点）只保留最后一次，避免每 2 秒广播刷爆表。
 */
// march_speed 的写入计数：每 100 次插入做一次上限裁剪，避免表无限增长
let _speedInserts = 0;

exports.recordMarchSpeed = (data) => {
  const d = data || {};
  const seconds = intOrNull(d.totalSec);
  const distance = numOrNull(d.distanceGrid);
  if (!(seconds > 0) || !(distance > 0)) return 0;
  const marchId = String(d.marchId || d.id || '').trim() || null;
  const fromC = d.fromCoord || null;
  const toC = d.toCoord || null;
  try {
    if (marchId) {
      const dup = get(`SELECT id FROM march_speed
         WHERE IFNULL(march_id,'') = ? AND IFNULL(from_coord,'') = ? AND IFNULL(to_coord,'') = ?`,
        marchId, fromC || '', toC || '');
      if (dup) {
        run('UPDATE march_speed SET distance = ?, seconds = ?, speed_gpm = ?, sec_per_grid = ? WHERE id = ?',
          distance, seconds, numOrNull(d.speedGpm), numOrNull(d.secPerGrid), dup.id);
        return 0;
      }
    }
    run(`INSERT INTO march_speed (march_id, player, alliance, from_coord, to_coord,
           distance, seconds, speed_gpm, sec_per_grid, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      marchId, d.player || null, d.alliance || null, fromC, toC,
      distance, seconds, numOrNull(d.speedGpm), numOrNull(d.secPerGrid),
      d.source || '5028');
    // 每 100 次插入裁剪一次：只留最近 MAX_MARCH_SPEED 行（学速度够用了）
    if ((++_speedInserts % 100) === 0) {
      try {
        const MAX_MARCH_SPEED = 5000;
        const n = Number((get('SELECT COUNT(*) AS n FROM march_speed') || {}).n) || 0;
        if (n > MAX_MARCH_SPEED) {
          run(`DELETE FROM march_speed WHERE id IN
               (SELECT id FROM march_speed ORDER BY id ASC LIMIT ?)`, n - MAX_MARCH_SPEED);
        }
      } catch (e) { /* 裁剪失败不影响写入 */ }
    }
    return 1;
  } catch (e) {
    return 0;
  }
};

exports.insertSightEnemy = (data, clientId) => {
  const d = data || {};
  const name = String(d.playerName || '').trim();
  if (!name) return 0;
  const date = d.snapDate || null;
  // 同一玩家同一天只保留最后一次目击，沙盘上表现为「最近出现在哪」
  const before = get(`SELECT id FROM sight_enemy
     WHERE player_name = ? AND IFNULL(snap_date,'') = ?`, name, date || '');
  if (before) {
    run(`UPDATE sight_enemy SET alliance_name = ?, hero_name = ?, troop = ?, countdown = ?,
         screen_x = ?, screen_y = ?, time_str = ?, source_client = ? WHERE id = ?`,
      d.allianceName || null, d.hero || null, d.troop || null, intOrNull(d.countdown),
      intOrNull(d.screenX), intOrNull(d.screenY), d.timeStr || null, clientId || null, before.id);
    return 0;
  }
  run(`INSERT INTO sight_enemy
       (player_name, alliance_name, hero_name, troop, countdown, screen_x, screen_y,
        time_str, snap_date, source_client)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    name, d.allianceName || null, d.hero || null, d.troop || null, intOrNull(d.countdown),
    intOrNull(d.screenX), intOrNull(d.screenY), d.timeStr || null, date, clientId || null);
  return 1;
};

exports.getPcapActions = (opts) => {
  const o = opts || {};
  const where = [];
  const args = [];
  if (o.date) { where.push('snap_date = ?'); args.push(o.date); }
  if (o.action) { where.push('action = ?'); args.push(o.action); }
  const limit = Math.max(1, Math.min(1000, Number(o.limit) || 300));
  return all(`SELECT * FROM pcap_action ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY id DESC LIMIT ?`, [...args, limit])
    .map(r => Object.assign({}, r, { heros: parseHeroJson(r.heros) }));
};

exports.getSightEnemies = (opts) => {
  const o = opts || {};
  const where = [];
  const args = [];
  if (o.date) { where.push('snap_date = ?'); args.push(o.date); }
  const limit = Math.max(1, Math.min(1000, Number(o.limit) || 300));
  return all(`SELECT * FROM sight_enemy ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY id DESC LIMIT ?`, [...args, limit]);
};

// ---------- 监视器：屏幕识别到的队伍状态 ----------

exports.insertTeamStatus = (data, clientId) => {
  const d = data || {};
  const hero = String(d.hero || d.name || '').trim();
  if (!hero) return 0;
  const status = String(d.status || '').trim();
  if (!status) return 0;
  // 【2026-11-28 全端审计】监视器是个人数据：归属只认登录账号（allianceCtx 注入）
  const uid = exports.currentUid();
  const before = get('SELECT id FROM team_status WHERE hero_name = ? AND (owner_uid IS NULL OR owner_uid = ?)',
    hero, uid);
  if (before) {
    run(`UPDATE team_status SET display_name = ?, status = ?, countdown = ?, seq_index = ?,
         icon_score = ?, time_str = ?, snap_date = ?, source_client = ?, owner_uid = ?,
         update_time = datetime('now','localtime') WHERE id = ?`,
      d.name || hero, status, intOrNull(d.countdown), intOrNull(d.index || d.seqIndex),
      numOrNull(d.iconScore), d.timeStr || null, d.snapDate || null, clientId || null,
      uid || null, before.id);
    return 0;
  }
  run(`INSERT INTO team_status
    (hero_name, display_name, status, countdown, seq_index, icon_score,
     time_str, snap_date, source_client, owner_uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    hero, d.name || hero, status, intOrNull(d.countdown), intOrNull(d.index || d.seqIndex),
    numOrNull(d.iconScore), d.timeStr || null, d.snapDate || null, clientId || null, uid || null);
  return 1;
};

exports.getTeamStatuses = (limit) => {
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  // 【2026-11-28 全端审计】只回本人抓的 + 老库无主行，不再看得到盟友的监视器
  return all(`SELECT * FROM team_status WHERE owner_uid IS NULL OR owner_uid = ?
              ORDER BY update_time DESC, id DESC LIMIT ?`, [exports.currentUid(), n]);
};

// ---------- 监视器：屏幕识别到的建设倒计时 ----------

exports.insertBuildStatus = (data, clientId) => {
  const d = data || {};
  const name = String(d.name || d.buildName || '').trim().slice(0, 20);
  if (!name) return 0;
  // 【2026-11-28 全端审计】监视器是个人数据：归属只认登录账号（allianceCtx 注入）
  const uid = exports.currentUid();
  const before = get('SELECT id FROM build_status WHERE build_name = ? AND (owner_uid IS NULL OR owner_uid = ?)',
    name, uid);
  if (before) {
    run(`UPDATE build_status SET level = ?, countdown = ?, kind = ?, time_str = ?,
         snap_date = ?, source_client = ?, owner_uid = ?,
         update_time = datetime('now','localtime') WHERE id = ?`,
      intOrNull(d.level), intOrNull(d.countdown), d.kind || null,
      d.timeStr || null, d.snapDate || null, clientId || null, uid || null, before.id);
    return 0;
  }
  run(`INSERT INTO build_status
    (build_name, level, countdown, kind, time_str, snap_date, source_client, owner_uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    name, intOrNull(d.level), intOrNull(d.countdown), d.kind || null,
    d.timeStr || null, d.snapDate || null, clientId || null, uid || null);
  return 1;
};

exports.getBuildStatuses = (limit) => {
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  // 【2026-11-28 全端审计】只回本人抓的 + 老库无主行
  return all(`SELECT * FROM build_status WHERE owner_uid IS NULL OR owner_uid = ?
              ORDER BY update_time DESC, id DESC LIMIT ?`, [exports.currentUid(), n]);
};

exports.getMonitorState = (userId) => {
  const row = get('SELECT state FROM monitor_state WHERE user_id = ?', Number(userId));
  if (!row || !row.state) return null;
  try {
    return JSON.parse(row.state);
  } catch (e) {
    return null;
  }
};

exports.saveMonitorState = (userId, state) => {
  const json = JSON.stringify(state || {});
  const uid = Number(userId);
  const before = get('SELECT id FROM monitor_state WHERE user_id = ?', uid);
  if (before) {
    run(`UPDATE monitor_state SET state = ?, update_time = datetime('now','localtime') WHERE id = ?`,
      json, before.id);
  } else {
    run(`INSERT INTO monitor_state (user_id, state) VALUES (?, ?)`, uid, json);
  }
  return true;
};

// ---------- 队伍库（来源：战报里的双方阵容） ----------

const NPC_TEAM_RE = /守军|城防|要塞|精兵|贼兵|流寇|山寨|野怪|民兵|军团长/;

/* 拆迁队口径（2026-12-01 用户定案，全端唯一标准）：
 *   ① 队伍里带了 冲车 / 云梯 / 投石轰击 / 陷阵营 任意一个战法 → 拆迁
 *   ② 队伍等级 1~29 级 → 拆迁（30 级及以上才算主力）
 * 不看兵力、不看坐标。等级未知（level_max 为空/0）不判拆迁 ——
 *   老战报没有武将明细时不能因为「读不到等级」就把整队当拆迁滤掉。
 * ⚠️ 客户端 js（pages.js / app.html）与安卓 Kotlin（LandWatch）各有一份同样的常量，
 *    改这里必须同步改那两处，否则「服务端滤了、悬浮窗还在显示」。 */
const DEMOLISH_SKILLS = ['冲车', '云梯', '投石轰击', '陷阵营', '土垒督战'];
const DEMOLISH_LEVEL_MAX = 29;   // <= 29 级一律算拆迁
const isDemolishSkill = (name) => DEMOLISH_SKILLS.some(k => String(name || '').includes(k));
/** 是否拆迁队：skillNames 为逗号串或数组，levelMax 为该队最高武将等级 */
const teamIsDemolish = (skillNames, levelMax) => {
  const names = Array.isArray(skillNames) ? skillNames : String(skillNames || '').split(',');
  if (names.some(isDemolishSkill)) return true;
  const lv = Number(levelMax) || 0;
  return lv >= 1 && lv <= DEMOLISH_LEVEL_MAX;
};
// skill_names 是逗号拼接的文本，用 || 拼 LIKE 模式，关键词始终走绑定参数。
// 等级条件：level_max 有值且 <= 29 也算拆迁；0/NULL（数据没采到）不排除。
const demolishExcludeSql = () =>
  'NOT (' + DEMOLISH_SKILLS.map(() => "skill_names LIKE '%' || ? || '%'").join(' OR ') + ')'
  + ' AND (IFNULL(level_max, 0) = 0 OR level_max > ' + DEMOLISH_LEVEL_MAX + ')';
// 别的模块（公众号团队/战报、悬浮窗）都用这一份判据，别再各自维护关键词表
exports.teamIsDemolish = teamIsDemolish;
exports.DEMOLISH_SKILLS = DEMOLISH_SKILLS;
exports.DEMOLISH_LEVEL_MAX = DEMOLISH_LEVEL_MAX;
const flagOn = (v) => v === true || String(v) === '1' || String(v) === 'true';

function normalizeTeamHeros(raw) {
  // 代号化后这一列可能是 Uint8Array(BLOB)，parseHeroJson 会统一解码；
  // 只有已经是数组（数据端直接给的对象）时才原样用。
  const list = Array.isArray(raw) ? raw : parseHeroJson(raw);
  const out = [];
  for (const h of list) {
    if (!h || !h.name) continue;
    const parts = String(h.name).split('|');
    const skills = [];
    for (const i of [1, 2, 3]) {
      const raw2 = h['skill' + i + 'Name'];
      if (!raw2) continue;
      const sp = String(raw2).split('|');
      skills.push({
        slot: i,
        name: sp[0], type: sp[1] || '',
        level: Number(h['skill' + i + 'Lv']) || 0,
        id: h['skill' + i + 'Id'] || null
      });
    }
    const gear = String(h.gearName || '').split('|');
    out.push({
      name: parts[0],
      troopSystem: parts[1] || h.troopSystem || '',
      nation: parts[2] || '',
      id: h.id || null,
      pos: h.posName || '',
      level: Number(h.level) || 0,
      troop: h.troopName || '',
      troopCode: h.troopCode == null ? null : h.troopCode,
      troopAdvance: Number(h.troopAdvance) || 0,
      skills,
      gear: gear[0] || '',
      gearType: gear[1] || '',
      gearLevel: Number(h.gearLevel) || 0,
      talent: h.attrName || '',
      talentId: h.attr == null ? null : h.attr,
      points: { a1: h.a1 || 0, a2: h.a2 || 0, a3: h.a3 || 0, a4: h.a4 || 0, a5: h.a5 || 0, a6: h.a6 || 0 },
      attrs: h.attrs || null,
      soldierMax: Number(h.fullSoldier) || 0,
      exp: Number(h.exp) || 0
    });
  }
  return out;
}

function upsertTeam(roleKey, side) {
  const heros = normalizeTeamHeros(side.heros);
  if (heros.length < 2) return 0;
  if (NPC_TEAM_RE.test(side.name || '')) return 0;
  const teamKey = heros.map(h => h.name).join('/');
  const skillNames = [];
  const gearNames = [];
  for (const h of heros) {
    for (const s of h.skills) if (s.name && !skillNames.includes(s.name)) skillNames.push(s.name);
    if (h.gear && !gearNames.includes(h.gear)) gearNames.push(h.gear);
  }
  const summary = {
    heros: JSON.stringify(heros),
    heroNames: teamKey,
    heroCount: heros.length,
    troop: Array.from(new Set(heros.map(h => h.troopSystem).filter(Boolean))).join('/'),
    levelMax: Math.max.apply(null, heros.map(h => h.level || 0)),
    skillNames: skillNames.join(','),
    gearNames: gearNames.join(','),
    side: side.key,
    alliance: side.union || null,
    roleId: side.roleId || null,
    roleName: side.name || null,
    timeStr: side.timeStr || null,
    battleRef: side.battleRef || null,
    clientId: side.clientId || null
  };
  const before = get('SELECT id FROM player_team WHERE role_key = ? AND team_key = ?', roleKey, teamKey);
  // 入库时刻统一用战报自身的时间：回填的历史队伍和实时抓到的队伍才排在同一条时间轴上
  const updatedAt = side.updatedAt || null;
  if (before) {
    // 同一支队伍再次出现 = 用最新战报的配置覆盖
    run(`UPDATE player_team SET heros = ?, hero_names = ?, hero_count = ?, troop = ?, level_max = ?,
              skill_names = ?, gear_names = ?, side = ?, alliance_name = ?, role_id = ?, role_name = ?,
              time_str = ?, battle_ref = ?, source_client = ?,
              update_time = COALESCE(?, datetime('now','localtime'))
         WHERE id = ?`,
      summary.heros, summary.heroNames, summary.heroCount, summary.troop, summary.levelMax,
      summary.skillNames, summary.gearNames, summary.side, summary.alliance, summary.roleId,
      summary.roleName, summary.timeStr, summary.battleRef, summary.clientId, updatedAt, before.id);
    return 0;
  }
  run(`INSERT INTO player_team
    (role_key, role_name, role_id, alliance_name, team_key, hero_names, hero_count, troop,
     level_max, skill_names, gear_names, heros, side, battle_ref, time_str, source, source_client,
     first_seen, update_time)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'battle', ?, datetime('now','localtime'), COALESCE(?, datetime('now','localtime')))`,
    roleKey, summary.roleName, summary.roleId, summary.alliance, teamKey, summary.heroNames,
    summary.heroCount, summary.troop, summary.levelMax, summary.skillNames, summary.gearNames,
    summary.heros, summary.side, summary.battleRef, summary.timeStr, summary.clientId, updatedAt);
  return 1;
}

/** 一条玩家对战战报里双方的阵容进队伍库；重复武将由查询层按最新战报裁决 */
exports.upsertTeamsFromBattle = (data, clientId) => {
  const src = data || {};
  const timeStr = src.timeStr || src.time_str || null;
  const updatedAt = src.updatedAt || timeStr || null;
  const battleRef = src.battleId != null ? String(src.battleId) : null;
  const sides = [
    {
      key: 'attack',
      name: src.attackName || src.attack_name || null,
      roleId: src.attackRoleId != null ? String(src.attackRoleId) : (src.attack_role_id != null ? String(src.attack_role_id) : null),
      union: src.attackUnionName || src.attack_union_name || null,
      heros: src.attackHeroInfo || src.attackHero || src.attack_hero || null,
      timeStr, battleRef, updatedAt, clientId
    },
    {
      key: 'defend',
      name: src.defendName || src.defend_name || null,
      roleId: src.defendRoleId != null ? String(src.defendRoleId) : (src.defend_role_id != null ? String(src.defend_role_id) : null),
      union: src.defendUnionName || src.defend_union_name || null,
      heros: src.defendHeroInfo || src.defendHero || src.defend_hero || null,
      timeStr, battleRef, updatedAt, clientId
    }
  ];
  let written = 0;
  for (const side of sides) {
    const roleKey = side.roleId || side.name;
    if (!roleKey) continue;
    try { written += upsertTeam(String(roleKey), side); } catch (err) { /* 单条阵容异常不影响战报入库 */ }
  }
  return written;
};

/** 队伍库回填：把已入库的同盟战报按时间正序重放一遍。
 *  player_team 只在数据端开「详细战报」时才写，历史战报里已有的阵容得靠这里补进来；
 *  正序重放 + 覆盖式更新，最后留在库里的就是每支队伍最新那一封的配置。 */
exports.backfillTeamsFromBattles = () => {
  const rows = all(`SELECT attack_name, defend_name, attack_union_name, defend_union_name,
        attack_hero, defend_hero, time_str, id
      FROM battle_report_other
      WHERE IFNULL(attack_hero, '') <> '' OR IFNULL(defend_hero, '') <> ''
      ORDER BY IFNULL(time_str, '') ASC, id ASC`);
  let written = 0;
  for (const r of rows) {
    try { written += exports.upsertTeamsFromBattle(Object.assign({}, r, { battleId: r.id }), null); }
    catch (err) { /* 单封战报的明细异常不影响其余回填 */ }
  }
  return { reports: rows.length, teams: written };
};

/** 我方判定：数据获取侧的主公簿同盟名 + 最近一次成员快照，和「同盟管理工具」里的系统组织无关 */
function ourSideInfo() {
  const my = exports.myGameUnion();
  return {
    unionName: String(my.unionName || ''),
    members: new Set((my.members || []).map(n => String(n || '').trim()).filter(Boolean))
  };
}

function isOurRole(our, roleName, allianceName) {
  return our.members.has(String(roleName || '').trim())
    || (!!our.unionName && String(allianceName || '').trim() === our.unionName);
}

/** 分组筛选值解析：'g:游戏分组名' / 'w:网页分组ID'
    放在 db 层，好让 /game/* 这类没有 features 依赖的路由也能用。 */
exports.parseGroupSel = (raw) => {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const game = [], web = [];
  for (const item of list) {
    const v = String(item || '').trim();
    if (!v) continue;
    if (v.startsWith('g:')) game.push(v.slice(2));
    else if (v.startsWith('w:')) web.push(Number(v.slice(2)));
  }
  return { game, web };
};

/** 网页分组 ID → 名称（限定在指定同盟范围内） */
exports.webGroupNamesFor = (allianceId, ids) => {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter(Boolean);
  if (!list.length) return [];
  const marks = list.map(() => '?').join(',');
  const args = [...list];
  let scopeSql = '';
  const aid = Number(allianceId) || 0;
  if (aid) {
    const scope = [aid];
    for (const s of all('SELECT id FROM alliances WHERE parent_id = ?', aid)) scope.push(Number(s.id));
    scopeSql = ` AND alliance_id IN (${scope.map(() => '?').join(',')})`;
    args.push(...scope);
  }
  try {
    return all(`SELECT name FROM web_groups WHERE id IN (${marks})${scopeSql}`, ...args).map(r => r.name);
  } catch (e) { return []; }
};

/** 成员名 → { game: 游戏分组, web: 网页自定义分组名[] } 索引。
    游戏分组来自数据获取快照 team_user，网页分组来自平台表 web_group_members。
    allianceId 传入时，网页分组只在该同盟（含下级）范围内取。 */
function memberGroupIndex(allianceId) {
  const game = new Map();
  const web = new Map();
  const snapDate = latestCleanSnapDate();
  if (snapDate) {
    for (const r of all('SELECT name, group_name FROM team_user WHERE snap_date = ?', snapDate)) {
      const n = String(r.name || '').trim();
      if (n && r.group_name) game.set(n, r.group_name);
    }
  }
  try {
    // 网页分组是同盟级的：不同同盟可能有同名分组，按同盟范围过滤才不会串
    let scopeSql = '';
    let scopeArgs = [];
    const aid = Number(allianceId) || 0;
    if (aid) {
      const scope = [aid];
      for (const s of all('SELECT id FROM alliances WHERE parent_id = ?', aid)) scope.push(Number(s.id));
      scopeSql = ` AND wg.alliance_id IN (${scope.map(() => '?').join(',')})`;
      scopeArgs = scope;
    }
    for (const r of all(`SELECT wgm.member_name AS name, wg.name AS gname
        FROM web_group_members wgm JOIN web_groups wg ON wg.id = wgm.group_id
        WHERE 1=1${scopeSql}`, ...scopeArgs)) {
      const n = String(r.name || '').trim();
      if (!n) continue;
      if (!web.has(n)) web.set(n, []);
      web.get(n).push(r.gname);
    }
  } catch (e) { /* 网页分组表可能还没建 */ }
  return { game, web };
}
exports.memberGroupIndex = memberGroupIndex;

/** 队伍查询：按玩家聚合，同名武将以最新战报那支队伍为准 */
exports.queryPlayerTeams = (opts) => {
  const o = opts || {};
  const page = Math.max(0, Number(o.page) || 0);
  const size = Math.max(1, Math.min(50, Number(o.size) || 20));
  const noDemolish = flagOn(o.noDemolish);
  // 个人查询（免费账号 / 只存战报的账号）：关键词换成「精确匹配自己」，
  // 且不参与我方/敌方判定 —— 个人库里没有主公簿成员快照，靠 isOurRole 会全员判成敌方。
  const selfOnly = !!o.selfOnly;
  const selfName = String(o.selfName || '').trim();
  const where = [];
  const args = [];
  const kw = selfName ? '' : String(o.keyword || '').trim();
  if (selfName) {
    where.push('(role_name = ? OR role_id = ?)');
    args.push(selfName, selfName);
  } else if (kw) {
    where.push('(role_name LIKE ? OR role_id LIKE ? OR team_key LIKE ? OR hero_names LIKE ?)');
    const like = '%' + kw + '%';
    args.push(like, like, like, like);
  }
  if (o.hero) { where.push('hero_names LIKE ?'); args.push('%' + String(o.hero).trim() + '%'); }
  if (o.skill) { where.push('skill_names LIKE ?'); args.push('%' + String(o.skill).trim() + '%'); }
  if (o.alliance) { where.push('alliance_name LIKE ?'); args.push('%' + String(o.alliance).trim() + '%'); }
  if (noDemolish) {
    where.push(demolishExcludeSql());
    for (const k of DEMOLISH_SKILLS) args.push(k);
  }
  const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  // 我方/敌方要靠成员名单比对，SQL 里塞不下，所以先取全部分组再切片分页
  const groups = all(
    `SELECT role_key, MAX(role_name) AS role_name, MAX(role_id) AS role_id,
            MAX(alliance_name) AS alliance_name, COUNT(*) AS teamCount,
            MAX(level_max) AS levelMax,
            MAX(update_time) AS update_time, MAX(time_str) AS lastBattle
       FROM player_team ${clause}
      GROUP BY role_key ORDER BY update_time DESC`, args);
  const our = selfOnly ? { unionName: '', members: new Set() } : ourSideInfo();
  const gidx = memberGroupIndex(o.allianceId);
  for (const g of groups) {
    g.our = selfOnly ? true : isOurRole(our, g.role_name, g.alliance_name);
    g.group = gidx.game.get(String(g.role_name || '').trim()) || '';
    g.webGroups = gidx.web.get(String(g.role_name || '').trim()) || [];
  }

  // 分组筛选：'g:游戏分组' / 'w:网页分组ID'，由上层传入已解析好的分组名集合
  // 空数组视为「该维度不筛选」（上层只选游戏分组时网页分组会是 []，不能当成全否）
  const gameSel = Array.isArray(o.gameGroups) && o.gameGroups.length ? o.gameGroups.map(String).filter(Boolean) : null;
  const webSel = Array.isArray(o.webGroups) && o.webGroups.length ? o.webGroups.map(String).filter(Boolean) : null;
  const minLv = Number(o.minLevel) || 0;
  const maxLv = Number(o.maxLevel) || 0;
  let matched = groups;
  if (gameSel || webSel) {
    matched = groups.filter(g => {
      if (gameSel && !gameSel.includes(String(g.group || ''))) return false;
      if (webSel && !webSel.some(w => (g.webGroups || []).includes(w))) return false;
      return true;
    });
  }
  if (minLv || maxLv) {
    matched = matched.filter(g => {
      const lv = Number(g.levelMax) || 0;
      if (minLv && lv < minLv) return false;
      if (maxLv && lv > maxLv) return false;
      return true;
    });
  }

  const side = String(o.side || '').trim();
  if (side === 'our') matched = matched.filter(g => g.our);
  else if (side === 'enemy') matched = matched.filter(g => !g.our);
  const content = matched.slice(page * size, page * size + size);
  for (const g of content) {
    g.teams = mapTeams(getRoleTeamRows(g.role_key, { noDemolish }));
    if (flagOn(o.exchange)) g.exchange = exports.getRoleExchange(g.role_key);
  }
  const ourCount = groups.reduce((n, g) => n + (g.our ? 1 : 0), 0);
  return {
    content,
    totalPages: Math.ceil(matched.length / size),
    totalElements: matched.length,
    ourCount,
    enemyCount: groups.length - ourCount,
    ourUnion: our.unionName,
    number: page,
    size
  };
};

function getRoleTeamRows(roleKey, opts) {
  const o = opts || {};
  const cond = ['role_key = ?'];
  const args = [String(roleKey)];
  if (flagOn(o.noDemolish)) {
    cond.push(demolishExcludeSql());
    for (const k of DEMOLISH_SKILLS) args.push(k);
  }
  return all(`SELECT * FROM player_team WHERE ${cond.join(' AND ')}
     ORDER BY update_time DESC, id DESC`, args);
}

/** 同一武将出现在多支队伍时，只有最新那支算 current，其余标 stale */
function mapTeams(rows) {
  const seen = new Set();
  return rows.map(row => {
    const heros = parseHeroJson(row.heros);
    const items = heros.map(h => {
      const key = h.name;
      const current = !seen.has(key);
      seen.add(key);
      return Object.assign({}, h, { stale: !current });
    });
    return {
      id: row.id,
      teamKey: row.team_key,
      side: row.side,
      troop: row.troop,
      levelMax: row.level_max,
      heroCount: row.hero_count,
      skillNames: String(row.skill_names || '').split(',').filter(Boolean),
      gearNames: String(row.gear_names || '').split(',').filter(Boolean),
      demolish: teamIsDemolish(row.skill_names, row.level_max),
      allianceName: row.alliance_name,
      roleName: row.role_name,
      roleId: row.role_id,
      battleTime: row.time_str,
      updateTime: row.update_time,
      firstSeen: row.first_seen,
      heros: items
    };
  });
}

exports.getRoleTeamDetail = (roleKey, opts) => {
  const o = opts || {};
  const key = String(roleKey || '').trim();
  if (!key) return null;
  let rows = getRoleTeamRows(key, o);
  if (!rows.length) {
    const byName = all(`SELECT role_key FROM player_team WHERE role_name = ? LIMIT 1`, key);
    if (byName.length) rows = getRoleTeamRows(byName[0].role_key, o);
  }
  if (!rows.length) return null;
  const head = rows[0];
  const our = ourSideInfo();
  return {
    roleKey: head.role_key,
    roleName: head.role_name,
    roleId: head.role_id,
    allianceName: head.alliance_name,
    our: isOurRole(our, head.role_name, head.alliance_name),
    ourUnion: our.unionName,
    teams: mapTeams(rows)
  };
};

// ---------- 攻城考勤 ----------
// 多个数据端会重复上报同一条战报，battle_id 上做唯一约束，重复的直接忽略
exports.insertAttendance = (list, clientId) => {
  let inserted = 0;
  const rows = Array.isArray(list) ? list : [list];
  for (const item of rows) {
    if (!item || item.battleId == null) continue;
    const before = get('SELECT id FROM attack_attendance WHERE battle_id = ?', String(item.battleId));
    if (before) continue;
    run(`INSERT INTO attack_attendance
      (battle_id, place, coord, attack_name, group_name, defend_name, kind, win, kills,
       result, result_str, time_str, source_client)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(item.battleId),
      item.place || item.widName || null,
      item.coord || null,
      item.attackName || null,
      item.groupName || null,
      item.defendName || null,
      item.kind === 'demolish' ? 'demolish' : 'main',
      item.win ? 1 : 0,
      Number(item.kills) || 0,
      Number(item.result) || 0,
      item.resultStr || null,
      item.timeStr || null,
      clientId || null
    );
    inserted += 1;
  }
  return inserted;
};

exports.getAttendance = (place, coord) => {
  const match = [];
  const args = [];
  if (place) { match.push('place LIKE ?'); args.push('%' + place + '%'); }
  if (coord) { match.push('coord LIKE ?'); args.push('%' + coord + '%'); }
  const where = match.length ? match.join(' OR ') : '1=1';
  return all(`SELECT * FROM attack_attendance WHERE ${where} ORDER BY time_str DESC LIMIT 3000`, ...args);
};

exports.getAttendanceSummary = (place, coord) => {
  const rows = exports.getAttendance(place, coord);
  const by = new Map();
  for (const r of rows) {
    const name = r.attack_name || '未知';
    const s = by.get(name) || {
      name, group: r.group_name || '未分组',
      main: 0, demolishRaw: 0, demolishWins: 0, kills: 0, records: []
    };
    if (r.kind === 'demolish') {
      s.demolishRaw += 1;
      if (r.win) s.demolishWins += 1;
    } else {
      s.main += 1;
      s.kills += Number(r.kills) || 0;
    }
    if (s.records.length < 20) {
      s.records.push({
        battleId: r.battle_id, time: r.time_str, place: r.place, coord: r.coord,
        defend: r.defend_name, result: r.result_str, kind: r.kind, win: !!r.win, kills: r.kills
      });
    }
    by.set(name, s);
  }
  const members = [...by.values()].map(s => Object.assign(s, {
    // 考勤口径：与守城精兵交战的次数再减去主力次数
    demolish: Math.max(0, s.demolishRaw - s.main),
    total: s.main + Math.max(0, s.demolishRaw - s.main)
  }));
  members.sort((a, b) => (b.main + b.demolishWins) - (a.main + a.demolishWins));
  return {
    place, coord, count: rows.length,
    hint: '主力按与城池守军交战的次数统计；拆迁按与守城精兵交战且获胜的次数统计，并扣除主力次数。拆迁战报需要单独拉取该城池“守城精兵”战报。',
    members
  };
};

// ---------- Baowu ----------
exports.insertBaowuList = (tab, list) => {
  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const name = r.name || null;
      const attr = r.codeCodeName || r.code_code_name || r.attr || null;
      // 同一页签下同名宝物只保留一条（价格/属性取最新）
      if (name) run('DELETE FROM baowu WHERE tab = ? AND name = ? AND IFNULL(code_code_name, \'\') = ?', tab, name, attr || '');
      run(
        `INSERT INTO baowu (tab, name, code, code_code_name, gong_shi, money, followers, time_str)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        tab,
        name,
        r.code || null,
        attr,
        r.gongShi != null ? r.gongShi : (r.gong_shi || 0),
        r.money != null ? r.money : (r.price || 0),
        r.followers || 0,
        r.timeStr || r.time_str || null
      );
    }
  });
  insertMany(list);
  return list.length;
};

exports.getBaowuTabs = () => {
  return all('SELECT DISTINCT tab AS data FROM baowu WHERE tab IS NOT NULL');
};

exports.getBaowuByTab = (tab) => {
  return all('SELECT * FROM baowu WHERE tab = ? ORDER BY id DESC', tab);
};

// ---------- Leaderboard ----------
exports.insertLeaderboardList = (list) => {
  const insertMany = transaction((rows) => {
    for (const r of rows) {
      const category = r.category || 'all';
      const name = r.name || null;
      // 同一榜单同一玩家只保留一行，反复上传用新数据覆盖
      if (name) {
        run('DELETE FROM leaderboard WHERE category = ? AND name = ?', category, name);
      }
      run(
        `INSERT INTO leaderboard (region_name, group_name, name, power, number, category)
         VALUES (?, ?, ?, ?, ?, ?)`,
        r.regionName || r.region_name || null,
        r.groupName || r.group_name || r.group || null,
        name,
        r.power || 0,
        r.number || 0,
        category
      );
    }
  });
  insertMany(list);
  return list.length;
};

exports.getLeaderboard = (category) => {
  if (category === 'photo1' || category === 'photo2') {
    // 旧版口径：photo1 = 本盟各分组上榜人数，photo2 = 各州上榜人数
    const key = category === 'photo1' ? 'group_name' : 'region_name';
    const where = category === 'photo1' ? `AND IFNULL(group_name,'') NOT IN ('', '非本盟')` : '';
    return all(`
      SELECT ${key} AS name, COUNT(*) AS power
      FROM leaderboard
      WHERE category = 'all' ${where}
      GROUP BY ${key}
      ORDER BY power DESC, name ASC
    `);
  }
  return all(`
    SELECT id, region_name, group_name AS "group", name, power, number, category
    FROM leaderboard
    WHERE category = ?
    ORDER BY number ASC, power DESC
  `, category);
};

// ---------- Battle Challenge ----------
exports.insertBattleChallenge = (data) => {
  const list = Array.isArray(data) ? data : [data];
  let count = 0;
  for (const row of list) {
    const content = row.content || null;
    const roleId = row.roleId || row.role_id || null;
    const battleId = row.battleId || row.battle_id || null;
    const timeStr = row.timeStr || row.time_str || null;
    if (!content) continue;
    // 同一句话重复推送时只留最新一条
    if (battleId) {
      run('DELETE FROM battle_challenge WHERE battle_id = ?', battleId);
    } else {
      run('DELETE FROM battle_challenge WHERE role_id IS ? AND content = ?', roleId, content);
    }
    run(
      `INSERT INTO battle_challenge (role_id, battle_id, alliance_name, account_full_id, content, time_str)
       VALUES (?, ?, ?, ?, ?, ?)`,
      roleId,
      battleId,
      row.allianceName || row.alliance_name || null,
      row.accountFullId || row.account_full_id || null,
      content,
      timeStr
    );
    count++;
  }
  return count;
};

exports.getBattleChallenges = () => {
  return all('SELECT * FROM battle_challenge ORDER BY id DESC');
};

// ---------- 游戏内同盟实时概况（cmd 100）----------
// 数据端解析同盟对象时字段名是明文（union_id / total_member / level / power …），
// 直接按名字取，不用猜下标。这里以 union_id 为主键覆盖写。
const _normUnionName = (x) => String(x || '').replace(/[\s\u00a0|｜丨·•]/g, '').replace(/漢/g, '汉').toLowerCase();
exports.upsertGameUnionInfo = (info) => {
  if (!info || typeof info !== 'object') return 0;
  const uid = Number(info.unionId || info.union_id);
  if (!uid) return 0;
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const name = String(info.unionName || info.name || '').slice(0, 120);
  // 【2026-11-29 区服维度】zone_key 与绑定表同口径；老客户端不带区服 → ''。
  const sid = String(info.serviceId || info.service_id || '').trim();
  const srv = String(info.serverName || info.server_name || '').trim();
  const zoneKey = sid ? ('sid:' + sid) : (srv ? ('srv:' + srv) : '');
  const args = [name, num(info.totalMember), num(info.totalMemberHistory), num(info.level),
    num(info.power), num(info.leaderId), String(info.leaderName || '').slice(0, 120),
    String(info.notice || '').slice(0, 600)];
  const rows = all('SELECT rowid AS rid, zone_key, union_name FROM game_union_info WHERE union_id = ?', uid);
  let row = null;
  if (zoneKey) {
    // 带区服：精确命中 (union_id, zone)；否则「收编」同 id 同名的老行（补上区服），
    // 都没有才新开一行 —— 不同服的同 id 同名/同名不同 id 各自独立，互不覆盖。
    row = rows.find(r => (r.zone_key || '') === zoneKey) || null;
    if (!row) {
      const adopt = rows.find(r => !(r.zone_key || '') && _normUnionName(r.union_name) === _normUnionName(name));
      if (adopt) {
        run('UPDATE game_union_info SET zone_key = ?, service_id = ?, server_name = ? WHERE rowid = ?',
          zoneKey, sid || null, srv || null, adopt.rid);
        row = { rid: adopt.rid, zone_key: zoneKey, union_name: adopt.union_name };
        console.log(`[db] game_union_info ${uid} 老行收编到 ${zoneKey}（${name}）`);
      }
    }
  } else {
    // 老客户端不带区服：只更新「名字一致」的行，避免跨服撞号互刷名字
    row = rows.find(r => _normUnionName(r.union_name) === _normUnionName(name)) || null;
    if (!row && rows.length) {
      // 名字都对不上：老客户端的新盟名不再覆盖任何已有行，落到无区服新行
      row = rows.find(r => !(r.zone_key || '') && !(r.union_name || '').trim()) || null;
    }
  }
  if (row) {
    // 用 COALESCE 保留旧值：数据端每次可能只带部分字段
    // （例如同一份概况重发、或某个版本少给 power），不能因为缺字段就把已有值清空。
    run(`UPDATE game_union_info SET union_name = COALESCE(NULLIF(?, ''), union_name),
         total_member = COALESCE(?, total_member),
         total_member_history = COALESCE(?, total_member_history),
         level = COALESCE(?, level), power = COALESCE(?, power),
         leader_id = COALESCE(?, leader_id),
         leader_name = COALESCE(NULLIF(?, ''), leader_name),
         notice = COALESCE(NULLIF(?, ''), notice),
         updated_at = datetime('now','localtime') WHERE rowid = ?`, [...args, row.rid]);
  } else {
    run(`INSERT INTO game_union_info (union_id, zone_key, service_id, server_name, union_name, total_member,
         total_member_history, level, power, leader_id, leader_name, notice) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [uid, zoneKey || null, sid || null, srv || null, ...args]);
  }
  return 1;
};

// 按游戏同盟 id 或名字取最近一份概况。网页成员页据此显示游戏内的真实人数。
// 【2026-11-29 区服维度】优先带区服的行（最新），无区服老行兜底。
exports.getGameUnionInfo = (unionId, name, zoneKey) => {
  const uid = Number(unionId);
  const nm = String(name == null ? '' : name).trim();
  const zk = String(zoneKey == null ? '' : zoneKey);
  let row = null;
  /* 【2026-12-04 串盟修复】有名字时**必须**按名字匹配，匹配不到就返回 null。
   * 旧逻辑在「有 union_id 但没有 zoneKey」时按 `ORDER BY (COALESCE(zone_key,'') = '') ASC`
   * 取 —— 优先命中**有 zone_key** 的那行。而跨服撞号时（1007 = X108 倾丨天上人间
   * 有 sid:80108 / X6172 漢丨建宁中兴 zone_key 为 null），建宁中兴永远读到天上人间，
   * 成员页就变成「名单 330 人（建宁中兴）+ 游戏内同盟 倾丨天上人间 380 人」。
   * 名字是撞号下唯一可靠的区分，宁可不显示也不能贴错盟。 */
  if (nm && zk) {
    row = get(`SELECT * FROM game_union_info WHERE union_name = ? AND COALESCE(zone_key,'') = ?
               ORDER BY updated_at DESC LIMIT 1`, nm, zk);
  }
  if (!row && nm) {
    row = get('SELECT * FROM game_union_info WHERE union_name = ? ORDER BY updated_at DESC LIMIT 1', nm);
  }
  if (!row && uid && zk) {
    row = get(`SELECT * FROM game_union_info WHERE union_id = ? AND COALESCE(zone_key,'') = ?
               ORDER BY updated_at DESC LIMIT 1`, uid, zk);
  }
  if (!row && uid && !nm) {
    // 没给名字才退回 union_id；且只认真正带 zone_key 的行，不带区服的无法区分撞号
    row = get(`SELECT * FROM game_union_info WHERE union_id = ? AND COALESCE(zone_key,'') <> ''
               ORDER BY updated_at DESC LIMIT 1`, uid);
  }
  if (!row) return null;
  return {
    unionId: row.union_id,
    unionName: row.union_name,
    zoneKey: row.zone_key == null ? '' : row.zone_key,
    serverName: row.server_name == null ? '' : row.server_name,
    totalMember: row.total_member,
    totalMemberHistory: row.total_member_history,
    level: row.level,
    power: row.power,
    leaderId: row.leader_id,
    leaderName: row.leader_name,
    notice: row.notice,
    updatedAt: row.updated_at,
  };
};

// ---------- Pcap Session ----------
// cmds：数据端最近一次上报的指令统计（"103x3 92x12"）。只留一份最新的，
// 用来回答「客户端到底有没有收到成员名单(cmd 103)」这种问题。
exports.upsertPcapSession = (clientId, cmds, tuStat) => {
  const row = get('SELECT * FROM pcap_session WHERE client_id = ?', clientId);
  const c = cmds ? String(cmds).slice(0, 800) : '';
  const t = tuStat ? String(tuStat).slice(0, 400) : '';
  if (row) {
    let sql = "UPDATE pcap_session SET last_seen = datetime('now','localtime'), packet_count = packet_count + 1";
    const args = [];
    if (c) { sql += ', cmds = ?'; args.push(c); }
    if (t) { sql += ', tu_stat = ?'; args.push(t); }
    sql += ' WHERE id = ?';
    args.push(row.id);
    run(sql, args);
  } else {
    run('INSERT INTO pcap_session (client_id, packet_count, cmds, tu_stat) VALUES (?, 1, ?, ?)',
      clientId, c, t);
  }
};

// 数据端上报的未知命令原始帧样本：反查成员名单真实命令号用
exports.insertFrameProbe = (clientId, cmd, size, payloadLen, sample) => {
  const c = String(clientId || '').slice(0, 120);
  const n = Number(cmd) || 0;
  // 样本不能截太短：全盟成员帧（cmd 711）解压后 136KB，
  // 之前按 20000 字符截断，正好把「一个成员对象数组」砍成看不懂的碎片，
  // 导致一直找不到名字/势力/武勋/贡献的字段位置。
  //
  // 【2026-11-03 再放宽】实测 cmd 99991 是游戏下发的「数据表导出」，
  // 解压后 446156 / 448299 字符，开头是表名清单（Tb_xxx,字段名;…），
  // 成员数据行在那串清单之后。截 400000 字符仍会在中途切断，
  // 存下来的还是「只有表名、没有数据」的半截 ——
  // 这才是「按 31 列权威布局扫全量样本 0 命中」的根本原因。
  // 放到 2MB，保证整帧（含成员数据行）能落库。
  const s = String(sample || '').slice(0, 2 * 1024 * 1024);
  run('INSERT INTO pcap_frame_probe (client_id, cmd, size, payload_len, sample) VALUES (?, ?, ?, ?, ?)',
    c, n, Number(size) || 0, Number(payloadLen) || 0, s);
  // 同一条命令只留最近 3 份样本，避免表无限膨胀
  run(`DELETE FROM pcap_frame_probe WHERE cmd = ? AND client_id = ?
       AND id NOT IN (SELECT id FROM pcap_frame_probe WHERE cmd = ? AND client_id = ?
                      ORDER BY id DESC LIMIT 3)`,
    n, c, n, c);
  return 1;
};

exports.listFrameProbes = (limit) => {
  const n = Math.min(Number(limit) || 50, 300);
  return all(`SELECT id, client_id, cmd, size, payload_len, created_at, sample
    FROM pcap_frame_probe ORDER BY id DESC LIMIT ${n}`);
};

exports.listPcapSessions = () => {
  // 早期版本把连接地址 (::ffff:127.0.0.1:59725) 当客户端 ID 记过账，这类历史行不再展示
  return all(`SELECT client_id, last_seen, packet_count,
      (strftime('%s','now','localtime') - strftime('%s', last_seen)) AS idle_seconds
    FROM pcap_session WHERE client_id NOT LIKE '%:%'
    ORDER BY last_seen DESC LIMIT 50`);
};

// ========== 支付订单 ==========
exports.insertPayOrder = (o) => {
  run(`INSERT INTO pay_orders (user_id, order_no, tier, amount, currency, gateway, pay_method, expire_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    o.userId, o.orderNo, o.tier, o.amount,
    o.currency || 'CNY', o.gateway || 'wechat', o.payMethod || 'manual', o.expireAt || null);
  return get('SELECT * FROM pay_orders WHERE order_no = ?', o.orderNo);
};
exports.getPayOrder = (orderNo) => get('SELECT * FROM pay_orders WHERE order_no = ?', orderNo);
exports.getPayOrderOwned = (userId, orderNo) =>
  get('SELECT * FROM pay_orders WHERE user_id = ? AND order_no = ?', userId, orderNo);
exports.markPayOrderPaid = (orderNo, info) => {
  const paidAt = info.paidAt || (new Date().toISOString().replace('T', ' ').slice(0, 19));
  run(`UPDATE pay_orders SET status='paid', trade_no=?, paid_at=?, raw_notify=? WHERE order_no=?`,
    info.tradeNo || null, paidAt, info.rawNotify || null, orderNo);
  return get('SELECT * FROM pay_orders WHERE order_no = ?', orderNo);
};
exports.closePayOrder = (orderNo, note) => {
  run(`UPDATE pay_orders SET status='closed', raw_notify=? WHERE order_no=?`, note || 'closed', orderNo);
  return get('SELECT * FROM pay_orders WHERE order_no = ?', orderNo);
};
exports.listUserPayOrders = (userId) =>
  all(`SELECT order_no, tier, amount, status, gateway, trade_no, paid_at, created_at, expire_at
       FROM pay_orders WHERE user_id = ? ORDER BY id DESC`, userId);

// 用户申报「我已付款」，等站长核销
exports.markPayOrderSubmitted = (orderNo, note) => {
  const at = new Date().toISOString().replace('T', ' ').slice(0, 19);
  run(`UPDATE pay_orders SET status='submitted', submitted_at=?, note=? WHERE order_no=? AND status='pending'`,
    at, note || null, orderNo);
  return get('SELECT * FROM pay_orders WHERE order_no = ?', orderNo);
};
// 站长确认收款（或平台回调确认）→ 落 paid
exports.confirmPayOrderPaid = (orderNo, info) => {
  const paidAt = info.paidAt || (new Date().toISOString().replace('T', ' ').slice(0, 19));
  run(`UPDATE pay_orders SET status='paid', trade_no=COALESCE(?, trade_no), paid_at=?,
       confirmed_by=COALESCE(?, confirmed_by), note=COALESCE(?, note), raw_notify=COALESCE(?, raw_notify)
       WHERE order_no=?`,
    info.tradeNo || null, paidAt, info.confirmedBy || null, info.note || null, info.rawNotify || null, orderNo);
  return get('SELECT * FROM pay_orders WHERE order_no = ?', orderNo);
};
// 后台订单流水（含账号信息），status 传空=全部
exports.listAllPayOrders = (opts) => {
  const o = opts || {};
  const where = [];
  const args = [];
  if (o.status) { where.push('o.status = ?'); args.push(o.status); }
  if (o.userId) { where.push('o.user_id = ?'); args.push(o.userId); }
  const sql = `SELECT o.order_no, o.user_id, o.tier, o.amount, o.status, o.gateway, o.pay_method,
      o.trade_no, o.paid_at, o.submitted_at, o.created_at, o.note, o.confirmed_by,
      u.username, u.nickname, u.game_name, u.member_level, u.member_expire_at
    FROM pay_orders o LEFT JOIN users u ON u.id = o.user_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY o.id DESC LIMIT ?`;
  args.push(Number(o.limit) || 200);
  return all(sql, ...args);
};
exports.countPayOrdersByStatus = () =>
  all(`SELECT status, COUNT(*) AS n FROM pay_orders GROUP BY status`);

// ========== 支付站点设置（收款方式 / 收款码 / 备注） ==========
exports.getPaySetting = (k, dflt) => {
  const row = get('SELECT v FROM pay_settings WHERE k = ?', k);
  return row && row.v != null ? row.v : (dflt === undefined ? null : dflt);
};
exports.setPaySetting = (k, v) => {
  run(`INSERT INTO pay_settings (k, v, updated_at) VALUES (?, ?, datetime('now','localtime'))
       ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at`, k, v == null ? null : String(v));
  return v;
};

// ========== 初始化 + 持久化 ==========

/** 加载或新建 sql.js 数据库实例。返回 Promise。 */
const ready = (async function init() {
  // sql.js 的 CJS 入口就是一个 async initSqlJs 函数，调用后返回 SqlJsStatic
  SQL = await initSqlJs();

  if (!fs.existsSync(DB_PATH)) {
    db = new SQL.Database();
    db.run(INIT_SQL);
    // 新建后立即落盘一份（空库），方便后续持久化逻辑统一
    writeDbFile(db.export());
    console.log('[db] 新建空库 + 建表:', DB_PATH);
  } else {
    try {
      const buf = dbcodec.readDbFileSync(DB_PATH);
      db = new SQL.Database(new Uint8Array(buf));
      // 兜底跑一下建表（老库可能缺表）
      db.run(INIT_SQL);
      console.log('[db] 从文件加载:', DB_PATH, buf.length, 'bytes（解压后）');
      // 顺手整理一次页（实测能把 71% 的页内空洞收回来），整理过就立刻落一份压缩包
      try {
        if (maybeVacuum({ db }, 'main', fileSizeOf(DB_PATH), '主库')) schedulePersist();
      } catch (_) { /* 整理失败不影响启动 */ }
    } catch (err) {
      const broken = DB_PATH + '.broken-' + Date.now();
      fs.renameSync(DB_PATH, broken);
      db = new SQL.Database();
      db.run(INIT_SQL);
      console.error('[db] 数据库无法读取，已备份为', broken, '并新建空库：', err.message);
    }
  }

  return { db, SQL };
})();

// 主库加载后立刻做 game_union_info 的区服维度重建（幂等）
ready.then(({ db: mainConn }) => {
  try { rebuildGameUnionInfoZone(mainConn, '主库'); } catch (e) { /* 已在函数内兜底 */ }
}).catch(() => {});

// 老库补列清单（CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段）。
// 抽到模块级：主库和每个同盟库都要用同一份清单 ——
// 分库后同盟库是独立文件，只迁主库会出现「主库有 contribute_total、同盟库没有」，
// 写入时 INSERT 直接报 no such column。
const COLUMN_ADDITIONS = [
    // 【#72 团改版】users 增加「额外所属的团」：alliance_id/legion_id 可同时有值，
    // 官职也各存各的（alliance_rank / legion_rank）。
    ['users', 'legion_id', 'INTEGER'],
    // 【2026-11-28 行军/指纹归属】5028 实时行军池、阵容指纹按「上报者的归属」隔离：
    // 同盟数据端抓的 → 归该盟（src_aid=rootAid）；无盟个人抓的 → 归本人（src_uid）。
    // 不同盟/不同账号的行军与指纹互不可见，杜绝跨盟串数据。
    ['march_team_fp', 'src_aid', 'INTEGER'],
    ['march_team_fp', 'src_uid', 'INTEGER'],
    ['users', 'legion_rank', "TEXT DEFAULT '成员'"],
    // 联合指挥改版：集火可卡秒（秒级约定时间）+ 一条指令多块地的明细表
    //   command_order_points 是新表（随主库 schema 复制到各同盟库），这里补的是新列。
    ['command_orders', 'meet_at_sec', 'TEXT'],
    ['command_orders', 'points_count', 'INTEGER DEFAULT 0'],
    ['command_order_points', 'meet_at_sec', 'TEXT'],
    // 战报的真实身份：游戏自己给的 battleId。以前只能拿「攻方+守方+秒级时间」
    // 当主键，集火时同一秒同一对玩家打两场会被当成一条覆盖掉（15 封只剩 8~13）。
    ['battle_report_other', 'battle_id', 'TEXT'],
    // 沙盘自动同步水位：沙盘地块由同盟战报推导，只在新战报进来时重算
    ['sandboxes', 'last_sync_battle_id', 'INTEGER DEFAULT 0'],
    ['sandboxes', 'last_sync_at', 'TEXT'],
    ['player_info', 'fen_name', 'TEXT'],
    // 【2026-11-28 账号隔离】抓取者账号：主公簿只给抓它的账号看（见 account_scope.js）。
    // 老库通过 ALTER 补列，历史行为 NULL，按「本库 = 本同盟」继续可见。
    ['player_info', 'owner_uid', 'INTEGER'],
    ['battle_report_other', 'owner_uid', 'INTEGER'],
    // 【2026-11-28 全端审计】监视器（屏幕识别队伍/建设倒计时）是抓取账号的
    // 个人数据，此前在同盟库全盟共读共写 —— A 的监视器能看到 B 的队伍倒计时。
    // 补 owner_uid 后只回「本人抓的 + 老库无主行」。
    ['team_status', 'owner_uid', 'INTEGER'],
    ['build_status', 'owner_uid', 'INTEGER'],
    // 主公簿（cmd 3686）全字段：老库通过 ALTER TABLE 补齐，新库由 INIT_SQL 直接建好
    ['player_info', 'fashion', 'INTEGER'],
    ['player_info', 'popularity', 'INTEGER'],
    ['player_info', 'likes', 'INTEGER'],
    ['player_info', 'intro', 'TEXT'],
    ['player_info', 'ip', 'TEXT'],
    ['player_info', 'location', 'TEXT'],
    ['player_info', 'birthday', 'TEXT'],
    ['player_info', 'gender', 'TEXT'],
    ['player_info', 'school', 'TEXT'],
    ['player_info', 'family', 'TEXT'],
    ['player_info', 'union_name', 'TEXT'],
    ['player_info', 'office', 'TEXT'],
    ['player_info', 'office_id', 'INTEGER'],
    ['player_info', 'group_name', 'TEXT'],
    ['player_info', 'server_name', 'TEXT'],
    ['player_info', 'power', 'INTEGER'],
    ['player_info', 'login_days', 'INTEGER'],
    ['player_info', 'max_season_kill', 'INTEGER'],
    ['player_info', 'max_wu', 'INTEGER'],
    ['player_info', 'max_power', 'INTEGER'],
    ['player_info', 'season_count', 'INTEGER'],
    ['player_info', 'max_siege', 'INTEGER'],
    ['player_info', 'max_kill_team', 'TEXT'],
    ['player_info', 'max_demolish', 'INTEGER'],
    ['player_info', 'scenic_count', 'INTEGER'],
    ['player_info', 'achievement_count', 'INTEGER'],
    ['player_info', 'raw_json', 'TEXT'],
    ['leaderboard', 'number', 'INTEGER DEFAULT 0'],
    ['battle_challenge', 'time_str', 'TEXT'],
    // 成员快照带主城坐标（cmd103 [6] / cmd220 [4] / 表协议 pos），老库 ALTER 补列
    ['team_user', 'pos', 'TEXT'],
    ['battle_report_other', 'x_coord', 'INTEGER'],
    ['battle_report_other', 'y_coord', 'INTEGER'],
    ['battle_report_other', 'all_exp', 'TEXT'],
    ['battle_report_other', 'mvp_svp_pos', 'TEXT'],
    ['battle_report_other', 'battle_extra', 'TEXT'],
    // 数据端现在全量上报战报（沙盘要看到全部交战），这几列把原来的筛选口径留在库里
    ['battle_report_other', 'is_city', 'INTEGER DEFAULT 0'],
    ['battle_report_other', 'is_ai', 'INTEGER DEFAULT 0'],
    ['battle_report_other', 'first_occupy', 'INTEGER DEFAULT 0'],
    ['role', 'db_name', 'TEXT'],
    // 屏幕识别标定后多出来的字段：地块地名/守军、完整到达时间、行军距离；敌方行军条的同盟与兵种
    ['pcap_action', 'land_name', 'TEXT'],
    ['pcap_action', 'garrison_level', 'INTEGER'],
    ['pcap_action', 'garrison_count', 'INTEGER'],
    ['pcap_action', 'total_troops', 'INTEGER'],
    ['pcap_action', 'arrive_time', 'TEXT'],
    ['pcap_action', 'march_distance', 'REAL'],
    ['pcap_action', 'enemy_troops', 'INTEGER'],
    ['sight_enemy', 'alliance_name', 'TEXT'],
    ['sight_enemy', 'troop', 'TEXT'],
    ['sight_enemy', 'countdown', 'INTEGER'],
    ['lineup_recommendations', 'enemy_alliance', 'TEXT'],
    ['lineup_recommendations', 'our_alliance', 'TEXT'],
    // 支付订单：手动收款核销所需字段（老库补列，新库由 INIT_SQL 建好）
    ['pay_orders', 'pay_method', "TEXT DEFAULT 'manual'"],
    ['pay_orders', 'submitted_at', 'TEXT'],
    ['pay_orders', 'confirmed_by', 'INTEGER'],
    ['pay_orders', 'note', 'TEXT'],
    // 下载链接：前台下载页改成从库里取，key 用于对应 Windows客户端/数据端/安卓 三个页签
    ['download_links', 'key', "TEXT DEFAULT ''"],
    ['download_links', 'version', "TEXT DEFAULT ''"],
    ['download_links', 'updated', "TEXT DEFAULT ''"],
    ['download_links', 'desc', "TEXT DEFAULT ''"],
    // 数据端最近上报过的指令统计（「103x3 92x12 …」）：
    // 成员名单老不更新时，靠它一眼看出客户端到底有没有收到过 cmd 103
    ['pcap_session', 'cmds', 'TEXT'],
    // 客户端自报的成员名单解析诊断（帧数/解析行数/丢弃行数/错误原因）
    ['pcap_session', 'tu_stat', 'TEXT'],
    // 成员「贡献总量」：同源项目 stzbHelper 的 cmd103 布局里 [2] 是总贡献、[7] 是本周贡献，
    // 我们以前只存了本周贡献，导致「贡献总量 58 万」这类数据根本无处可放。
    ['team_user', 'contribute_total', 'INTEGER DEFAULT 0'],
    // 网站同盟 = 游戏同盟（cmd100）。名称跟随游戏改名，display_alias 留给站长自定义。
    ['alliances', 'union_id', 'INTEGER'],
    ['alliances', 'game_union_name', 'TEXT'],
    ['alliances', 'display_alias', 'TEXT'],
    ['alliances', 'name_locked', 'INTEGER DEFAULT 0'],
    ['alliances', 'sync_enabled', 'INTEGER DEFAULT 1'],
    // 武将 JSON 代号化成 BLOB 后 SQL 的 LIKE 搜不到名字，这里留一份明文索引。
    ['battle_report_other', 'hero_names', 'TEXT'],
    // v1-plus 赛季绑定：业务数据真正挂到季节上，支持按赛季隔离 / 归档对比
    ['battle_report_other', 'season_id', 'INTEGER DEFAULT 0'],
    ['alliance_command', 'season_id', 'INTEGER DEFAULT 0'],
    ['alliance_command_receipt', 'season_id', 'INTEGER DEFAULT 0'],
    ['alliance_report_submissions', 'season_id', 'INTEGER DEFAULT 0'],
    ['player_team', 'season_id', 'INTEGER DEFAULT 0'],
    ['alliance_members', 'season_id', 'INTEGER DEFAULT 0'],
];

/* ============ 同步层（v2）：字段级 merge + 水位 ============
 * 目标：多个数据端上传同一业务键时，云端「保留最新 + 自动补全」——
 *   旧值为空、新值非空 → 补齐；两边都有值 → 取 updated_at/来源更新的那份；
 *   没有任何字段变化 → 不写、不发号（水位不空转）。
 * 绝对不能再整行 DELETE + INSERT：那会把先上传的完整字段用后上传的残缺行覆盖掉。
 *
 * 这些列是**同盟库**里的业务表列，必须走 COLUMN_ADDITIONS（applyColumnAdditions 幂等），
 * 并且 migrate() 会遍历 alliance_data/*.sqlite 逐个补列落盘。
 * 教训：只改主库会让同盟库缺列，INSERT 直接 no such column。
 */
const SYNC_TABLES = [
  'battle_report_other', 'player_team', 'team_user', 'team_user_day',
  'sandbox_tiles', 'sandbox_allies', 'alliance_members', 'battle_report',
  'battle_report_ai', 'attack_attendance', 'player_info', 'pcap_action',
  'member_files', 'sight_enemy', 'leaderboard', 'mainforce_result',
  'weekly_reports', 'siege_daily_stats', 'road_reports', 'forum_posts',
  'command_orders', 'lineup_recommendations', 'battle_city', 'build_status'
];
// 【2026-12-04】「只存档、不下发」的表。
// 成员名单是最典型的：各端应该用**自己刚抓到的那一份**显示，云端只当存档。
// 下发名单只会带来两个后果：① 同步体积大、首屏慢；② 别盟的名单被写进本机索引，
// 出现「短暂显示我是 XX 盟成员 / 名单人数忽然变成几百」这类串盟。
// 注意：这里只挡「下发」（pull / bootstrap / 对账），**不挡入库**——
// WS 数据帧与 /sync/push 照常写库，存档能力不受影响。
const PULL_BLOCKED_TABLES = new Set(['team_user', 'team_user_day']);
/** 这张表是否允许下发给客户端。 */
function isSyncPullable(table) {
  const t = String(table || '');
  return SYNC_TABLES.includes(t) && !PULL_BLOCKED_TABLES.has(t);
}
exports.isSyncPullable = isSyncPullable;
exports.PULL_BLOCKED_TABLES = PULL_BLOCKED_TABLES;

// 每张表的业务键（不是自增 id）。同步 push/merge 靠它认领同一条记录。
// 🔴 存在性对账完全拿它当「可辨识编号」，所以每个键都必须满足两点：
//    ① 列真的存在（列不存在时取值恒 undefined，编号会退化成常量 → 整表算成 1 条，
//       对账永远判「已齐」，缺多少都发现不了）；
//    ② 组合在同一张表里唯一（不唯一则多条共用一个编号，拉回来只写一条，其余永远缺）。
//    2026-12-01 体检修正三处：player_team 的 role_id 常年为 NULL（改 role_key+team_key）、
//    battle_report 没有 time_str 列（改 city+attack+create_time）、
//    attack_attendance 没有 member_name 列（改 battle_id+attack_name）。
//    改这里必须同步跑 server/tests/_sync_keys_audit.js。
const SYNC_KEYS = {
  battle_report_other: ['battle_id'],
  player_team: ['role_key', 'team_key'],
  team_user: ['role_id', 'snap_date'],
  team_user_day: ['name', 'snap_time'],
  sandbox_tiles: ['sandbox_id', 'x', 'y'],
  sandbox_allies: ['sandbox_id', 'name'],
  alliance_members: ['alliance_id', 'member_name'],
  battle_report: ['city_name', 'attack_name', 'create_time'],
  battle_report_ai: ['tab', 'time_str'],
  attack_attendance: ['battle_id', 'attack_name'],
  player_info: ['role_id'],
  pcap_action: ['time_str', 'x_coord', 'y_coord', 'action'],
  member_files: ['alliance_id', 'member_name'],
  sight_enemy: ['time_str', 'x_coord', 'y_coord'],
  leaderboard: ['snap_date', 'name'],
  mainforce_result: ['snap_date', 'member_name'],
  weekly_reports: ['week_key', 'member_name'],
  siege_daily_stats: ['stat_date', 'member_name'],
  road_reports: ['time_str', 'member_name'],
  forum_posts: ['id'],
  command_orders: ['id'],
  lineup_recommendations: ['id'],
  battle_city: ['name'],
  build_status: ['member_name']
};
// 频道模式：扩展既有 alliance_command_channel（新库由 INIT_SQL 直接建好，老同盟库在这里补）
for (const [c, t] of [
  ['channel_no','TEXT'], ['parent_id','INTEGER DEFAULT 0'], ['channel_type',"TEXT DEFAULT 'main'"],
  ['status',"TEXT DEFAULT 'enabled'"], ['expire_time','TEXT'], ['config',"TEXT DEFAULT '{}'"],
  ['password_hash','TEXT'], ['visibility',"TEXT DEFAULT 'members'"],
  ['created_by_uid','INTEGER'], ['owner_uid','INTEGER'], ['archived_at','TEXT'], ['deleted_at','TEXT']
]) COLUMN_ADDITIONS.push(['alliance_command_channel', c, t]);
for (const t of SYNC_TABLES) {
  COLUMN_ADDITIONS.push([t, 'sync_seq', 'INTEGER DEFAULT 0']);
  COLUMN_ADDITIONS.push([t, 'updated_at', 'TEXT']);
  COLUMN_ADDITIONS.push([t, 'source_client', 'TEXT']);
  COLUMN_ADDITIONS.push([t, 'deleted_at', 'TEXT']);
}
exports.SYNC_TABLES = SYNC_TABLES;
exports.SYNC_KEYS = SYNC_KEYS;
exports.SYNC_TABLES = SYNC_TABLES;

// 给任意一个 sql.js 连接补列（表不存在则跳过）
function applyColumnAdditions(conn, additions) {
  for (const [table, column, type] of additions) {
    try {
      const stmt = conn.db.prepare(`PRAGMA table_info(${table})`);
      const cols = [];
      try { while (stmt.step()) cols.push(stmt.getAsObject().name); } finally { stmt.free(); }
      if (cols.length && !cols.includes(column)) {
        conn.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
        console.log(`[db] 补列 ${table}.${column}`);
      }
    } catch (err) { /* 老库没这张表就跳过 */ }
  }
}

// 【2026-11-29】game_union_info 老表主键是 union_id（每服独立编号会跨服撞号），
// 重建为 (union_id, IFNULL(zone_key,'')) 唯一。幂等：已有 zone_key 列则跳过。
function rebuildGameUnionInfoZone(connDb, label) {
  try {
    const stmt = connDb.prepare('PRAGMA table_info(game_union_info)');
    const cols = [];
    try { while (stmt.step()) cols.push(stmt.getAsObject().name); } finally { stmt.free(); }
    if (!cols.length || cols.includes('zone_key')) return;   // 表不存在或已迁移
    connDb.run(`
      BEGIN;
      CREATE TABLE game_union_info_z (
        union_id INTEGER NOT NULL,
        zone_key TEXT,
        service_id TEXT,
        server_name TEXT,
        union_name TEXT,
        total_member INTEGER,
        total_member_history INTEGER,
        level INTEGER,
        power INTEGER,
        leader_id INTEGER,
        leader_name TEXT,
        notice TEXT,
        updated_at TEXT DEFAULT (datetime('now','localtime'))
      );
      INSERT INTO game_union_info_z (union_id, zone_key, union_name, total_member, total_member_history,
        level, power, leader_id, leader_name, notice, updated_at)
        SELECT union_id, NULL, union_name, total_member, total_member_history,
          level, power, leader_id, leader_name, notice, updated_at FROM game_union_info;
      DROP TABLE game_union_info;
      ALTER TABLE game_union_info_z RENAME TO game_union_info;
      CREATE UNIQUE INDEX IF NOT EXISTS ix_gui_zone ON game_union_info(union_id, IFNULL(zone_key,''));
      COMMIT;
    `);
    console.log(`[db] game_union_info 已重建为区服维度 (${label || ''})`);
  } catch (err) {
    console.error('[db] game_union_info 重建失败（保持旧结构）:', (err && err.message) || err);
    try { connDb.run('ROLLBACK'); } catch (e2) { /* 未开事务 */ }
  }
}

// 老库补列
exports.migrate = () => {
  const additions = COLUMN_ADDITIONS;
  for (const [table, column, type] of additions) {
    try {
      const cols = all(`PRAGMA table_info(${table})`).map(c => c.name);
      if (cols.length && !cols.includes(column)) {
        run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    } catch (err) { /* 老库没这张表就跳过 */ }
  }
  // 同盟库是独立文件，主库 ALTER 迁不到它们身上 —— 逐个打开补列并落盘。
  // 不做这步，成员「贡献总量」写进 alliance_data/<aid>.sqlite 时会 no such column。
  try {
    if (fs.existsSync(ALLIANCE_DIR)) {
      // 【2026-11-28】命名库（区号-同盟名.sqlite）与遗留数字库都认
      for (const [aidNum] of listAllianceFiles()) {
        const conn = getAConn(aidNum);
        applyColumnAdditions(conn, COLUMN_ADDITIONS);
        try { rebuildGameUnionInfoZone(conn.db, '同盟库#' + aidNum); } catch (e) { /* 函数内兜底 */ }
        writeAllianceFile(aidNum, conn.db.export());
      }
    }
  } catch (err) { console.error('[db] 同盟库补列失败:', (err && err.message) || err); }

  // 老快照只存了翻译后的官职（「官职26」「司空（指挥）」这种），编号没落库。
  // 从随包存的 raw_json 里把 union[6] 补出来，往后官职表改口径不用重抓就能刷新。
  try {
    const rows = all('SELECT id, raw_json FROM player_info WHERE office_id IS NULL'
      + " AND raw_json IS NOT NULL AND raw_json != ''");
    for (const row of rows) {
      try {
        const info = (JSON.parse(row.raw_json) || [])[1] || {};
        const id = Number(Array.isArray(info.union) ? info.union[6] : 0);
        if (Number.isInteger(id) && id > 0) run('UPDATE player_info SET office_id = ? WHERE id = ?', id, row.id);
      } catch (err) { /* 这一行的正文不是合法 JSON，跳过 */ }
    }
  } catch (err) { /* 老库没这张表就跳过 */ }
};

// ========== 索引 ==========
// 建索引的顺序有讲究：先「排序列」，再「等值列」，最后「范围列」——
// SQLite 只能用一个索引做 ORDER BY，范围列放最后才能让前面的列继续走索引定位。
//
// battle_report_other 是全站最热的表（战报分页 / 交换比 / 战线汇报 / 全盟统计
// 都要扫它），原来一个索引都没有，全靠 SELECT * 全表扫。行数涨到几万行后
// 战报分析页会明显变慢，这里把实际查询用到的列都补上。
const INDEX_SQL = [
  // 战报去重按 battle_id 查（写入前先删同号旧行）
  `CREATE INDEX IF NOT EXISTS ix_bro_battle_id ON battle_report_other(battle_id)`,
  // 分页排序：ORDER BY IFNULL(time_str,'') DESC, id DESC
  // 单列 time_str 索引对 IFNULL(...) 表达式无效，必须用表达式索引；
  // 列方向也要写成 DESC，否则排序键与索引顺序对不上，会多一次 TEMP B-TREE 排序。
  `CREATE INDEX IF NOT EXISTS ix_bro_time ON battle_report_other(IFNULL(time_str,'') DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS ix_bro_ts ON battle_report_other(time_str, id)`,
  // 攻守双方名字：成员档案 / 队伍档案 / 分组筛选都按玩家名命中
  `CREATE INDEX IF NOT EXISTS ix_bro_attack_name ON battle_report_other(attack_name)`,
  `CREATE INDEX IF NOT EXISTS ix_bro_defend_name ON battle_report_other(defend_name)`,
  // 双方同盟名：全盟交换比 / 跨盟对比按同盟名过滤
  `CREATE INDEX IF NOT EXISTS ix_bro_attack_union ON battle_report_other(attack_union_name)`,
  `CREATE INDEX IF NOT EXISTS ix_bro_defend_union ON battle_report_other(defend_union_name)`,
  // 坐标：沙盘按坐标范围筛地块
  `CREATE INDEX IF NOT EXISTS ix_bro_coord ON battle_report_other(x_coord, y_coord)`,
  // 玩家交战过滤：全盟交换比固定带 IFNULL(is_ai,0)=0 AND IFNULL(is_city,0)=0。
  // 查询写的是 IFNULL(...) 表达式，普通列索引对不上，同样得用表达式索引。
  `CREATE INDEX IF NOT EXISTS ix_bro_pvp ON battle_report_other(IFNULL(is_ai,0), IFNULL(is_city,0))`,
  // 攻城战报：is_city=1 过滤 + 按时间倒序，排序键也放进索引
  `CREATE INDEX IF NOT EXISTS ix_bro_city ON battle_report_other(is_city, IFNULL(time_str,'') DESC)`,
  // 其它按日期聚合的热点表
  `CREATE INDEX IF NOT EXISTS ix_team_user_day_date ON team_user_day(snap_time)`,
  `CREATE INDEX IF NOT EXISTS ix_team_user_date ON team_user(snap_date)`,
  `CREATE INDEX IF NOT EXISTS ix_attendance_time ON attack_attendance(time_str)`,
  `CREATE INDEX IF NOT EXISTS ix_attendance_name ON attack_attendance(attack_name)`,
  // 账号隔离：主公簿按抓取者过滤（owner_uid 为空的是升级前的老行，走同一索引也能命中）
  `CREATE INDEX IF NOT EXISTS ix_player_info_owner ON player_info(owner_uid, role_id)`,
// 访问统计：按时间倒序取最近、按天聚合、按页面排行、按访客去重算 UV
  `CREATE INDEX IF NOT EXISTS ix_visit_ts ON visit_log(ts)`,
  `CREATE INDEX IF NOT EXISTS ix_visit_day ON visit_log(day, ts)`,
  `CREATE INDEX IF NOT EXISTS ix_visit_page ON visit_log(page, ts)`,
  `CREATE INDEX IF NOT EXISTS ix_visit_visitor ON visit_log(visitor, ts)`,
];

/** 幂等建索引。CREATE INDEX IF NOT EXISTS 可重复执行，老库首次启动自动迁移。 */
exports.ensureIndexes = () => {
  const created = [];
  for (const sql of INDEX_SQL) {
    const name = (sql.match(/ix_\w+/) || ['?'])[0];
    try {
      run(sql);
      created.push(name);
    } catch (err) {
      console.warn('[db] 建索引失败:', name, err.message);
    }
  }
  return created;
};

// 清理历史重复行（同一天/同一场战斗只留最新一条）
exports.cleanupDuplicates = () => {
  const statements = [
    'DELETE FROM team_user WHERE id NOT IN (SELECT MAX(id) FROM team_user GROUP BY snap_date, name)',
    'DELETE FROM team_user_day WHERE id NOT IN (SELECT MAX(id) FROM team_user_day GROUP BY name, date(snap_time))',
    "DELETE FROM baowu WHERE id NOT IN (SELECT MAX(id) FROM baowu GROUP BY tab, name, IFNULL(code_code_name,''))",
    'DELETE FROM battle_report WHERE id NOT IN (SELECT MAX(id) FROM battle_report GROUP BY city_name, IFNULL(attack_name,\'\'))',
    "DELETE FROM battle_report_ai WHERE id NOT IN (SELECT MAX(id) FROM battle_report_ai GROUP BY tab, IFNULL(union_name,''), IFNULL(name,''))",
    "DELETE FROM leaderboard WHERE id NOT IN (SELECT MAX(id) FROM leaderboard GROUP BY category, IFNULL(name,''))",
    "DELETE FROM battle_report_other WHERE id NOT IN (SELECT MAX(id) FROM battle_report_other GROUP BY IFNULL(attack_name,''), IFNULL(defend_name,''), IFNULL(time_str,''))"
  ];
  for (const sql of statements) {
    try { run(sql); } catch (err) { /* ignore */ }
  }
};

// ========== 首页 / 站点概览 ==========

/**
 * 各数据源的最后更新时间。
 *
 * 看板以前只拿 team_user 的 MAX(snap_date) 当「最后快照」，可成员名单只有
 * 游戏内打开【同盟成员】界面（cmd 103）才会下发 —— 用户在那儿一直战报，
 * 战报已经是最新的，看板却永远停在成员名单那一天，看着就像整站不刷新。
 * 这里把每类数据的最后时间都吐出来，前端才能分开说清楚。
 */
exports.getDataFreshness = () => {
  const one = (sql) => { try { return get(sql) || {}; } catch (e) { return {}; } };
  // 【2026-12-03】成员快照计数只认人数合规的完整快照，否则看板会把跨服混合
  // 快照的 534 人也算成「本盟成员数」。
  const tuSnap = latestCleanSnapDate();
  const tu = one('SELECT MAX(snap_date) AS last, COUNT(*) AS n FROM team_user');
  const tuN = tuSnap ? one('SELECT ' + JSON.stringify(tuSnap) + ' AS last, COUNT(*) AS n FROM team_user WHERE snap_date = ' + JSON.stringify(tuSnap)) : {};
  const br = one('SELECT MAX(time_str) AS last, COUNT(*) AS n FROM battle_report_other');
  const pt = one('SELECT MAX(time_str) AS last, COUNT(*) AS n FROM player_team');
  const bc = one('SELECT MAX(create_time) AS last, COUNT(*) AS n FROM battle_report');
  const pi = one('SELECT COUNT(*) AS n FROM player_info');
  const bw = one('SELECT COUNT(*) AS n FROM baowu');
  return {
    teamUser: { last: String((tuN.last || tu.last) || '').slice(0, 10), total: Number(tuN.n != null ? tuN.n : tu.n) || 0 },
    battleReport: { last: String(br.last || ''), total: Number(br.n) || 0 },
    playerTeam: { last: String(pt.last || ''), total: Number(pt.n) || 0 },
    cityBattle: { last: String(bc.last || ''), total: Number(bc.n) || 0 },
    playerInfo: { total: Number(pi.n) || 0 },
    baowu: { total: Number(bw.n) || 0 },
  };
};

/** 首页统计卡片数据 */
exports.getHomeSummary = () => {
  // 【2026-11-28 口径变更】名单快照不再合并历史数据，统计只看最新一份快照：
  // 第一次抓取有、最新一次没有的人（退盟）不该被算进看板。
  // 最新快照人数偏少说明这次没抓全，页面的提示条会说明，不由服务端偷偷回填。
  const eff = effectiveTeamUserRows();
  const rows = eff.rows || [];
  const latestDate = eff.snapDate || null;
  const names = new Set();
  let totalWu = 0;
  for (const r of rows) {
    if (!r || !r.name) continue;
    if (!names.has(r.name)) {
      names.add(r.name);
      totalWu += Number(r.wu) || 0;
    }
  }
  const team = { members: names.size, totalWu };

  // 注意：分库之后不能再写成「一条 SQL 里多个子查询」——
  // 选库只看语句里第一个 FROM 的表名，`SELECT (SELECT … FROM role), (SELECT … FROM battle_report)`
  // 会被判成主库查询，而主库里的同盟表是空的，页面上就是「战报 0 / 宝物 0」。
  // 每张表单独查，各自走自己的库。
  const cnt = (sql) => { try { const r = get(sql); return Number(r && r.n) || 0; } catch (e) { return 0; } };
  const counts = {
    roleCount: cnt('SELECT COUNT(*) AS n FROM role'),
    treasureCount: cnt('SELECT COUNT(*) AS n FROM baowu'),
    cityBattleCount: cnt('SELECT COUNT(*) AS n FROM battle_report'),
    playerBattleCount: cnt('SELECT COUNT(*) AS n FROM battle_report_other'),
    cityCount: cnt('SELECT COUNT(*) AS n FROM battle_city'),
  };

  const player = exports.getPlayerProfile();

  const members = team.members || 0;
  const wuTotal = team.totalWu || 0;

  return {
    memberCount: members,
    totalWu: wuTotal,
    avgWu: members ? Math.round(wuTotal / members) : 0,
    treasureCount: counts.treasureCount || 0,
    battleCount: (counts.cityBattleCount || 0) + (counts.playerBattleCount || 0),
    cityCount: counts.cityCount || 0,
    roleCount: counts.roleCount || 0,
    latestSnapshot: latestDate,
    freshness: exports.getDataFreshness(),
    player,
  };
};

/** 首页近期动态：玩家战报 + 攻城战报 合并后按时间倒序 */
exports.getHomeActivity = (limit) => {
  const n = Math.max(1, Math.min(20, Number(limit) || 6));
  const rows = all(
    `SELECT * FROM (
        SELECT 'player' AS kind, id, attack_name AS actor, defend_name AS target,
               result_str AS result, time_str AS timeStr, wid_name AS place,
               attack_union_name AS unionName
          FROM battle_report_other
        UNION ALL
        SELECT 'city' AS kind, id, attack_name AS actor, city_name AS target,
               '' AS result, create_time AS timeStr, city_name AS place,
               group_name AS unionName
          FROM battle_report
     ) ORDER BY timeStr DESC, id DESC LIMIT ?`, n
  );
  return rows;
};

const WIN_RESULTS = new Set([1, 2, 3, 4, 5, 10, 18]);
const LOSE_RESULTS = new Set([0]);
const DRAW_RESULTS = new Set([6, 7, 8, 13]);

function heroTeamKey(heros) {
  return heros.map((h) => h && h.name ? h.name : '?').join(' / ');
}

function outcomeOf(result, side) {
  if (WIN_RESULTS.has(result)) return side === 'attack' ? 'win' : 'lose';
  if (LOSE_RESULTS.has(result)) return side === 'attack' ? 'lose' : 'win';
  if (DRAW_RESULTS.has(result)) return 'draw';
  return null;
}

function emptyStat() {
  return { battles: 0, win: 0, draw: 0, lose: 0, troops: 0, levels: 0, players: new Set(), lastTime: '' };
}

function finalizeStat(s) {
  const battles = s.battles || 0;
  return {
    battles,
    win: s.win,
    draw: s.draw,
    lose: s.lose,
    winRate: battles ? Math.round((s.win / battles) * 1000) / 10 : 0,
    drawRate: battles ? Math.round((s.draw / battles) * 1000) / 10 : 0,
    loseRate: battles ? Math.round((s.lose / battles) * 1000) / 10 : 0,
    avgTroops: battles ? Math.round(s.troops / battles) : 0,
    avgLevel: battles ? Math.round((s.levels / battles) * 10) / 10 : 0,
    lastTime: s.lastTime || ''
  };
}

/** 玩家胜率 / 队伍胜率：以同盟战报中的双方阵容为样本 */
exports.getWinRateData = (opts) => {
  opts = opts || {};
  const keyword = String(opts.keyword || '').trim();
  const minLevel = Math.max(0, Number(opts.minLevel) || 0);
  const minTroops = Math.max(0, Number(opts.minTroops) || 0);
  const maxTroops = Math.max(0, Number(opts.maxTroops) || 0);
  // 分组筛选：'g:游戏分组' / 'w:网页分组名'
  const gameSel = Array.isArray(opts.gameGroups) ? opts.gameGroups.map(String).filter(Boolean) : [];
  const webSel = Array.isArray(opts.webGroups) ? opts.webGroups.map(String).filter(Boolean) : [];
  const gidx = memberGroupIndex(opts.allianceId);
  const playerInSel = (name) => {
    if (!gameSel.length && !webSel.length) return true;
    const n = String(name || '').trim();
    if (gameSel.length && !gameSel.includes(gidx.game.get(n) || '')) return false;
    if (webSel.length && !webSel.some(w => (gidx.web.get(n) || []).includes(w))) return false;
    return true;
  };
  const rows = all(`SELECT * FROM battle_report_other ORDER BY IFNULL(time_str,'') DESC, id DESC`).map(withHeroInfo);
  const players = new Map();
  const teams = new Map();
  // 交换比统计：按玩家在三个时间窗口（今日/本周/赛季）分别累计
  const winEx = new Map();   // player -> {day:{w,l}, week:{...}, season:{...}}
  const troopEx = new Map(); // player -> {day:{ourLost,enemyLost}, ...}
  const winExTeam = new Map();
  const troopExTeam = new Map();

  const accept = (heroes) => {
    if (!heroes || !heroes.length) return false;
    const levels = heroes.map((h) => Number(h.level) || 0);
    if (minLevel && Math.min.apply(null, levels) < minLevel) return false;
    const troops = heroes.reduce((a, h) => a + (Number(h.fullSoldier) || Number(h.curSoldier) || 0), 0);
    if (!troops) return false;
    if (minTroops && troops < minTroops) return false;
    if (maxTroops && troops > maxTroops) return false;
    return true;
  };

  const record = (bucket, key, heroes, outcome, timeStr) => {
    let s = bucket.get(key);
    if (!s) { s = emptyStat(); bucket.set(key, s); }
    s.battles++;
    s[outcome]++;
    s.troops += heroes.reduce((a, h) => a + (Number(h.fullSoldier) || Number(h.curSoldier) || 0), 0) / heroes.length;
    s.levels += heroes.reduce((a, h) => a + (Number(h.level) || 0), 0) / heroes.length;
    if (!s.lastTime || String(timeStr || '') > s.lastTime) s.lastTime = String(timeStr || '');
    return s;
  };

  for (const row of rows) {
    const result = Number(row.result);
    const pairs = [
      ['attack', row.attack_name, row.attackHeroInfo || []],
      ['defend', row.defend_name, row.defendHeroInfo || []]
    ];
    // 交换比统计独立于「有武将明细」的过滤：只要有兵力和结果就能算
    const ts = String(row.time_str || '');
    const inDay = ts >= dayStartStr();
    const inWeek = ts >= weekStartStr();
    const inSeason = ts >= seasonStartStr();
    const winBucket = (map, key) => {
      let b = map.get(key);
      if (!b) { b = { day: { w: 0, l: 0 }, week: { w: 0, l: 0 }, season: { w: 0, l: 0 } }; map.set(key, b); }
      return b;
    };
    const lossBucket = (map, key) => {
      let b = map.get(key);
      if (!b) { b = { day: { our: 0, enemy: 0 }, week: { our: 0, enemy: 0 }, season: { our: 0, enemy: 0 } }; map.set(key, b); }
      return b;
    };
    for (const [side, player, heroes] of pairs) {
      if (!player) continue;
      const outcome = outcomeOf(result, side);
      if (!outcome) continue;
      const n = String(player).trim();
      // 交换比：只统计玩家对战（双方同盟名非空）
      const otherUnion = side === 'attack' ? (row.defend_union_name || '') : (row.attack_union_name || '');
      const myUnion = side === 'attack' ? (row.attack_union_name || '') : (row.defend_union_name || '');
      if (myUnion && otherUnion && myUnion !== otherUnion) {
        const ourLost = sideLossOf(row, side);
        const enemyLost = sideLossOf(row, side === 'attack' ? 'defend' : 'attack');
        const wb = winBucket(winEx, n);
        const lb = lossBucket(troopEx, n);
        const windows = [];
        if (inDay) windows.push('day');
        if (inWeek) windows.push('week');
        if (inSeason) windows.push('season');
        for (const w of windows) {
          if (outcome === 'win') wb[w].w++;
          else if (outcome === 'lose') wb[w].l++;
          lb[w].our += ourLost;
          lb[w].enemy += enemyLost;
        }
        if (heroes.length && windows.length) {
          const tkey = heroTeamKey(heroes);
          const pairKey = n + '\u0001' + tkey;
          const wtb = winBucket(winExTeam, pairKey);
          const ltb = lossBucket(troopExTeam, pairKey);
          for (const w of windows) {
            if (outcome === 'win') wtb[w].w++;
            else if (outcome === 'lose') wtb[w].l++;
            ltb[w].our += ourLost;
            ltb[w].enemy += enemyLost;
          }
        }
      }
      if (!playerInSel(player)) continue;
      if (!accept(heroes)) continue;
      const teamKey = heroTeamKey(heroes);
      const playerStat = record(players, player, heroes, outcome, row.time_str);
      playerStat.players.add(player);
      const pairKey = player + '\u0001' + teamKey;
      const teamStat = record(teams, pairKey, heroes, outcome, row.time_str);
      teamStat.players.add(player);
      if (!teamStat.teamKey) teamStat.teamKey = teamKey;
    }
  }

  const playerRows = [...players.entries()].map(([player, s]) => {
    const ownTeams = [];
    for (const [key, t] of teams.entries()) {
      const sep = key.indexOf('\u0001');
      if (key.slice(0, sep) !== player) continue;
      const info = finalizeStat(t);
      info.team = t.teamKey;
      ownTeams.push(info);
    }
    ownTeams.sort((a, b) => b.battles - a.battles);
    const info = finalizeStat(s);
    info.player = player;
    info.teams = ownTeams;
    info.group = gidx.game.get(player) || '';
    info.webGroups = gidx.web.get(player) || [];
    info.exchange = exchangeWindows(winEx.get(player), troopEx.get(player));
    return info;
  });

  const teamRows = [...teams.entries()].map(([key, t]) => {
    const info = finalizeStat(t);
    info.team = t.teamKey;
    info.players = [...t.players];
    info.playerCount = info.players.length;
    info.exchange = exchangeWindows(winExTeam.get(key), troopExTeam.get(key));
    return info;
  });

  const filterByKeyword = (label) => !keyword || label.includes(keyword);
  playerRows.sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);
  teamRows.sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);

  if (keyword) {
    // 玩家页按玩家名筛选；队伍页按阵容或参与玩家筛选
    return {
      players: playerRows.filter((p) => filterByKeyword(p.player)),
      teams: teamRows.filter((t) => filterByKeyword(t.team) || t.players.some((p) => p.includes(keyword)))
    };
  }
  return { players: playerRows, teams: teamRows };
};

// ===================== 战报统计中心（武将/战法/对手/撞州/时段） =====================
// 全部基于 battle_report_other，自动路由到当前登录同盟的私有库。

function heroTeamDisplay(heroes) {
  const hs = (heroes || []).filter(h => h && h.name).sort((a, b) => (POS_ORDER[b.posName] || 0) - (POS_ORDER[a.posName] || 0));
  return hs.map(h => heroBaseName(h.name)).join(' / ') || '?';
}

function aggBucket() {
  return { battles: 0, win: 0, draw: 0, lose: 0, troops: 0, levels: 0, lastTime: '' };
}
function finalizeAgg(s) {
  const b = s.battles || 0;
  return {
    battles: b, win: s.win || 0, draw: s.draw || 0, lose: s.lose || 0,
    winRate: b ? Math.round((s.win / b) * 1000) / 10 : 0,
    drawRate: b ? Math.round((s.draw / b) * 1000) / 10 : 0,
    loseRate: b ? Math.round((s.lose / b) * 1000) / 10 : 0,
    avgTroops: b ? Math.round(s.troops / b) : 0,
    avgLevel: b ? Math.round((s.levels / b) * 10) / 10 : 0,
    lastTime: s.lastTime || ''
  };
}

/** 武将 / 战法 胜率：以「某武将/战法出现在某一方阵容」为样本，统计该方胜负 */
exports.getHeroWinRate = (opts) => {
  opts = opts || {};
  const keyword = String(opts.keyword || '').trim();
  const minBattles = Math.max(1, Number(opts.minBattles) || 1);
  const limit = Math.min(300, Math.max(1, Number(opts.limit) || 100));
  const rows = all(`SELECT * FROM battle_report_other ORDER BY IFNULL(time_str,'') DESC, id DESC`).map(withHeroInfo);
  const heroMap = new Map();
  const skillMap = new Map();
  for (const row of rows) {
    const result = Number(row.result);
    const pairs = [['attack', row.attackHeroInfo || []], ['defend', row.defendHeroInfo || []]];
    for (const [side, heroes] of pairs) {
      if (!heroes || !heroes.length) continue;
      const outcome = outcomeOf(result, side);
      if (!outcome) continue;
      const teamTroops = heroes.reduce((a, h) => a + (Number(h.fullSoldier) || Number(h.curSoldier) || 0), 0);
      const teamLevel = heroes.reduce((a, h) => a + (Number(h.level) || 0), 0);
      for (const h of heroes) {
        const name = heroBaseName(h.name);
        if (!name) continue;
        let s = heroMap.get(name);
        if (!s) { s = aggBucket(); s.name = name; heroMap.set(name, s); }
        s.battles++; s[outcome]++;
        s.troops += teamTroops / heroes.length;
        s.levels += teamLevel / heroes.length;
        if (String(row.time_str || '') > s.lastTime) s.lastTime = String(row.time_str || '');
        for (let i = 1; i <= 3; i++) {
          const sk = heroBaseName(h['skill' + i + 'Name']);
          if (!sk) continue;
          let sk2 = skillMap.get(sk);
          if (!sk2) { sk2 = aggBucket(); sk2.name = sk; skillMap.set(sk, sk2); }
          sk2.battles++; sk2[outcome]++;
          sk2.troops += (Number(h.fullSoldier) || Number(h.curSoldier) || 0);
          sk2.levels += (Number(h.level) || 0);
          if (String(row.time_str || '') > sk2.lastTime) sk2.lastTime = String(row.time_str || '');
        }
      }
    }
  }
  let heroRows = [...heroMap.values()].filter(s => s.battles >= minBattles).map(s => Object.assign(finalizeAgg(s), { name: s.name }));
  let skillRows = [...skillMap.values()].filter(s => s.battles >= minBattles).map(s => Object.assign(finalizeAgg(s), { name: s.name }));
  if (keyword) {
    const kw = keyword.toLowerCase();
    heroRows = heroRows.filter(r => r.name.toLowerCase().includes(kw));
    skillRows = skillRows.filter(r => r.name.toLowerCase().includes(kw));
  }
  heroRows.sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);
  skillRows.sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);
  return {
    heroes: heroRows.slice(0, limit),
    warSkills: skillRows.slice(0, limit),
    totals: { heroes: heroMap.size, warSkills: skillMap.size, matched: heroRows.length }
  };
};

/** 对手画像：以我方同盟视角，统计与各敌方同盟的交战胜率/兵力交换比/常用对位阵容 */
exports.getOpponentProfile = (opts) => {
  opts = opts || {};
  const keyword = String(opts.keyword || '').trim();
  const minBattles = Math.max(1, Number(opts.minBattles) || 1);
  const u = ourSideInfo();
  const ourUnion = (u && u.unionName) || '';
  const rows = all(`SELECT * FROM battle_report_other ORDER BY IFNULL(time_str,'') DESC, id DESC`).map(withHeroInfo);
  const oppMap = new Map();
  for (const row of rows) {
    const result = Number(row.result);
    let ourSide = null, oppUnion = '';
    // 【2026-12-03】盟名归一化：装饰符/前后缀不同也算同一家（以前会漏掉我方战报）
    if (ourUnion && unionName.same(row.attack_union_name, ourUnion)) { ourSide = 'attack'; oppUnion = row.defend_union_name || ''; }
    else if (ourUnion && unionName.same(row.defend_union_name, ourUnion)) { ourSide = 'defend'; oppUnion = row.attack_union_name || ''; }
    if (!ourSide || !oppUnion) continue;
    const outcome = outcomeOf(result, ourSide);
    if (!outcome) continue;
    const ourLost = sideLossOf(row, ourSide);
    const enemyLost = sideLossOf(row, ourSide === 'attack' ? 'defend' : 'attack');
    let s = oppMap.get(oppUnion);
    if (!s) { s = { union: oppUnion, battles: 0, win: 0, draw: 0, lose: 0, ourLost: 0, enemyLost: 0, lastTime: '', ourTeams: new Map() }; oppMap.set(oppUnion, s); }
    s.battles++; s[outcome]++;
    s.ourLost += ourLost; s.enemyLost += enemyLost;
    if (String(row.time_str || '') > s.lastTime) s.lastTime = String(row.time_str || '');
    const ourHeroes = ourSide === 'attack' ? row.attackHeroInfo : row.defendHeroInfo;
    if (ourHeroes && ourHeroes.length) {
      const tk = heroTeamKey(ourHeroes);
      let t = s.ourTeams.get(tk);
      if (!t) { t = { team: tk, battles: 0, win: 0, draw: 0, lose: 0 }; s.ourTeams.set(tk, t); }
      t.battles++; t[outcome]++;
    }
  }
  let list = [...oppMap.values()].filter(s => s.battles >= minBattles).map(s => {
    const b = s.battles || 0;
    const troopExchange = s.ourLost > 0 ? Math.round((s.enemyLost / s.ourLost) * 100) / 100 : (s.enemyLost > 0 ? null : 0);
    const winExchange = s.lose > 0 ? Math.round((s.win / s.lose) * 100) / 100 : null;
    const teams = [...s.ourTeams.values()].sort((a, b) => b.battles - a.battles).slice(0, 5)
      .map(t => ({ team: t.team, battles: t.battles, winRate: t.battles ? Math.round((t.win / t.battles) * 1000) / 10 : 0 }));
    return {
      union: s.union, battles: b, win: s.win, draw: s.draw, lose: s.lose,
      winRate: b ? Math.round((s.win / b) * 1000) / 10 : 0,
      troopExchange, winExchange, lastTime: s.lastTime, topTeams: teams
    };
  });
  if (keyword) list = list.filter(r => r.union.toLowerCase().includes(keyword.toLowerCase()));
  list.sort((a, b) => b.battles - a.battles);
  return { opponents: list, totals: { opponents: oppMap.size, matched: list.length }, ourUnion };
};

/** 撞州/克制分析：按坐标 wid 聚类，对比同一地块上的多份战报（真正的「撞州」=同坐标多队交战） */
exports.getClashAnalysis = (opts) => {
  opts = opts || {};
  const minReports = Math.max(2, Number(opts.minReports) || 3);
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 100));
  const rows = all(`SELECT * FROM battle_report_other ORDER BY IFNULL(time_str,'') DESC, id DESC`).map(withHeroInfo);
  const clusters = new Map();
  for (const row of rows) {
    const be = bec.decode(row.battle_extra);
    const widRaw = be && be.wid != null ? be.wid : '';
    const wid = String(widRaw).trim();
    if (!wid) continue;
    let c = clusters.get(wid);
    if (!c) { c = { wid, x: Math.floor(Number(wid) / 10000), y: Number(wid) % 10000, time: '', reports: [] }; clusters.set(wid, c); }
    if (String(row.time_str || '') > c.time) c.time = String(row.time_str || '');
    const result = Number(row.result);
    c.reports.push({ side: 'attack', player: row.attack_name || '', union: row.attack_union_name || '', outcome: outcomeOf(result, 'attack'), team: heroTeamDisplay(row.attackHeroInfo), battleId: String(row.battle_id || '') });
    c.reports.push({ side: 'defend', player: row.defend_name || '', union: row.defend_union_name || '', outcome: outcomeOf(result, 'defend'), team: heroTeamDisplay(row.defendHeroInfo), battleId: String(row.battle_id || '') });
  }
  let list = [...clusters.values()].filter(c => c.reports.length >= minReports);
  list.sort((a, b) => String(b.time).localeCompare(String(a.time)));
  return { clashes: list.slice(0, limit), totals: { clusters: clusters.size, matched: list.length } };
};

/** 时段胜率：以我方同盟视角，按小时（0-23）聚合攻防胜负与兵力交换比 */
exports.getHourlyWinRate = (opts) => {
  opts = opts || {};
  const u = ourSideInfo();
  const ourUnion = (u && u.unionName) || '';
  const rows = all(`SELECT result, time_str, attack_union_name, defend_union_name, attack_hp, attack_now, defend_hp, defend_now FROM battle_report_other`);
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, battles: 0, win: 0, draw: 0, lose: 0, ourLost: 0, enemyLost: 0 }));
  for (const r of rows) {
    const ts = String(r.time_str || '');
    const m = ts.match(/ (\d{2}):/);
    if (!m) continue;
    const h = Number(m[1]);
    let ourSide = null;
    if (ourUnion && unionName.same(r.attack_union_name, ourUnion)) ourSide = 'attack';
    else if (ourUnion && unionName.same(r.defend_union_name, ourUnion)) ourSide = 'defend';
    if (!ourSide) continue;
    const outcome = outcomeOf(Number(r.result), ourSide);
    if (!outcome) continue;
    const cell = hours[h];
    cell.battles++; cell[outcome]++;
    cell.ourLost += sideLossOf(r, ourSide);
    cell.enemyLost += sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
  }
  const list = hours.map(c => {
    const b = c.battles || 0;
    return {
      hour: c.hour, battles: b, win: c.win, draw: c.draw, lose: c.lose,
      winRate: b ? Math.round((c.win / b) * 1000) / 10 : 0,
      troopExchange: c.ourLost > 0 ? Math.round((c.enemyLost / c.ourLost) * 100) / 100 : (c.enemyLost > 0 ? null : 0)
    };
  });
  const totalBattles = list.reduce((a, c) => a + c.battles, 0);
  return { hours: list, totals: { totalBattles }, ourUnion };
};

// ===================== 增量转码（锁定 BLOB 体积优势） =====================
// 把同盟库里仍是明文 JSON 的武将/队伍列转成代号化 BLOB。
// 在进程内（与服务器同一 sql.js 连接）执行，避免「两个 sql.js 实例写同一文件互相覆盖」。
// 只处理 typeof === 'string' 的明文行，已是 BLOB(Uint8Array) 的跳过；所以可安全反复调用。
const ENCODE_TARGETS = [
  { table: 'battle_report_other', col: 'attack_hero', kind: 'battle' },
  { table: 'battle_report_other', col: 'defend_hero', kind: 'battle' },
  { table: 'player_team', col: 'heros', kind: 'team' }
];
exports.ENCODE_TARGETS = ENCODE_TARGETS;

exports.incrementalEncodeHeroes = (aid, opts) => {
  opts = opts || {};
  const { encodeHeroes } = require('./hero_codec');
  const targets = ENCODE_TARGETS;
  const stats = { aid: Number(aid), total: 0, encoded: 0, skipped: 0, errors: 0, byTable: {} };
  for (const t of targets) {
    const key = t.table + '.' + t.col;
    stats.byTable[key] = { total: 0, encoded: 0, skipped: 0, errors: 0 };
    let rows;
    try { rows = allA(Number(aid), `SELECT id, ${t.col} AS v FROM ${t.table}`); }
    catch (e) { stats.byTable[key].error = String(e && e.message || e); continue; }
    for (const r of rows) {
      const st = stats.byTable[key];
      st.total++; stats.total++;
      const v = r.v;
      if (v == null || typeof v !== 'string') { st.skipped++; stats.skipped++; continue; }
      let arr;
      try { arr = JSON.parse(v); } catch (e) { st.skipped++; stats.skipped++; continue; }
      if (!Array.isArray(arr)) { st.skipped++; stats.skipped++; continue; }
      try {
        const blob = encodeHeroes(t.kind, arr);
        runA(Number(aid), `UPDATE ${t.table} SET ${t.col}=? WHERE id=?`, [blob, r.id]);
        st.encoded++; stats.encoded++;
      } catch (e) { st.errors++; stats.errors++; }
    }
  }
  return stats;
};

/**
 * 分片版增量转码：一次只处理一批明文行，片间由调用方 await 让出事件循环。
 * 与旧实现的区别：
 *   1) 用 typeof(col)='text' 在 SQL 侧只捞明文行，不再整表 SELECT 进内存；
 *   2) 用 id 游标推进，JSON 解析失败 / 脏数据行也能跨过去，不会死循环；
 *   3) 每批默认 120 行，调度器每批之后 await setImmediate()，HTTP 请求插得进来。
 * 返回 done=true 表示这一列已经没有更多明文行。
 */
exports.incrementalEncodeHeroesSlice = (aid, opts) => {
  opts = opts || {};
  const t = ENCODE_TARGETS.find(x => x.table === opts.table && x.col === opts.col);
  if (!t) throw new Error('非法转码目标: ' + opts.table + '.' + opts.col);
  const { encodeHeroes } = require('./hero_codec');
  const afterId = Math.max(0, Number(opts.afterId) || 0);
  const limit = Math.max(1, Math.min(500, Number(opts.batchSize) || 120));
  const rows = allA(Number(aid),
    `SELECT id, ${t.col} AS v FROM ${t.table} WHERE typeof(${t.col}) = 'text' AND id > ? ORDER BY id LIMIT ?`,
    [afterId, limit]);
  const out = {
    encoded: 0, skipped: 0, errors: 0, scanned: rows.length,
    lastId: afterId, done: rows.length < limit
  };
  for (const r of rows) {
    const id = Number(r.id);
    if (id > out.lastId) out.lastId = id;
    const v = r.v;
    if (v == null || typeof v !== 'string') { out.skipped++; continue; }
    let arr;
    try { arr = JSON.parse(v); } catch (e) { out.skipped++; continue; }
    if (!Array.isArray(arr)) { out.skipped++; continue; }
    try {
      const blob = encodeHeroes(t.kind, arr);
      runA(Number(aid), `UPDATE ${t.table} SET ${t.col}=? WHERE id=?`, [blob, r.id]);
      out.encoded++;
    } catch (e) { out.errors++; }
  }
  return out;
};

/** 成员活跃 & 流失预警：对比最近若干次成员快照，找出活跃 / 流失 / 新增成员 */
exports.getMemberActivity = (opts) => {
  opts = opts || {};
  const lookback = Math.max(2, Math.min(20, Number(opts.lookback) || 3));
  const rows = all(`SELECT DISTINCT snap_date AS d FROM team_user WHERE snap_date IS NOT NULL AND snap_date <> '' ORDER BY snap_date DESC`).map(r => r.d).filter(Boolean);
  if (!rows.length) return { snapshots: 0, latestSnap: null, active: [], churned: [], joined: [], totals: { active: 0, churned: 0, joined: 0 } };
  const latest = rows[0];
  const compareIdx = Math.min(lookback, rows.length - 1);
  const compareSnap = rows[compareIdx];
  const latestSet = new Set(all(`SELECT name FROM team_user WHERE snap_date = ?`, latest).map(r => String(r.name || '').trim()).filter(Boolean));
  const compareSet = new Set(all(`SELECT name FROM team_user WHERE snap_date = ?`, compareSnap).map(r => String(r.name || '').trim()).filter(Boolean));
  const churned = [...compareSet].filter(n => !latestSet.has(n)).map(n => ({ name: n, lastSeen: compareSnap }));
  const joined = [...latestSet].filter(n => !compareSet.has(n)).map(n => ({ name: n }));
  const active = [...latestSet].map(n => ({ name: n }));
  return {
    snapshots: rows.length,
    latestSnap: latest,
    compareSnap,
    lookback,
    active: active.slice(0, 500),
    churned: churned.slice(0, 500),
    joined: joined.slice(0, 500),
    totals: { active: active.length, churned: churned.length, joined: joined.length }
  };
};

/** 站长总览：跨所有同盟库聚合（战报数 / 成员数 / 数据新鲜度 / 最近战报时间） */
exports.getSiteOverview = () => {
  const alliances = all(`SELECT id, name, IFNULL(NULLIF(game_union_name, ''), display_alias) AS union_name FROM alliances ORDER BY id`).map(r => ({ id: Number(r.id), name: String(r.name || ''), unionName: String(r.union_name || '') }));
  const rows = [];
  for (const a of alliances) {
    const aid = a.id;
    try {
      const b = getA(aid, 'SELECT COUNT(*) AS n, MAX(time_str) AS t, MIN(time_str) AS mt FROM battle_report_other');
      const mSnap = exports.rosterSnapDateA(aid);
      const mRow = mSnap
        ? getA(aid, 'SELECT COUNT(*) AS n FROM team_user WHERE snap_date = ?', [mSnap])
        : null;
      const wRows = getA(aid, 'SELECT COUNT(*) AS n FROM weekly_reports');
      const last = b && b.t ? String(b.t) : '';
      let freshHours = null;
      if (last) {
        const t = new Date(last.replace(' ', 'T') + (last.length <= 10 ? 'T00:00:00' : '')).getTime();
        if (!isNaN(t)) freshHours = Math.max(0, Math.round((Date.now() - t) / 3600000));
      }
      rows.push({
        aid, name: a.name, unionName: a.unionName,
        battles: b ? (b.n || 0) : 0,
        members: mRow ? (mRow.n || 0) : 0,
        weeklyReports: wRows ? (wRows.n || 0) : 0,
        lastBattle: last, firstBattle: b && b.mt ? String(b.mt) : '',
        freshHours
      });
    } catch (e) {
      rows.push({ aid, name: a.name, unionName: a.unionName, battles: 0, members: 0, weeklyReports: 0, error: String(e && e.message || e) });
    }
  }
  return {
    alliances: rows,
    totals: { alliances: rows.length, battles: rows.reduce((s, r) => s + (r.battles || 0), 0), members: rows.reduce((s, r) => s + (r.members || 0), 0) }
  };
};

/* ============================ 战报检索（撞库 / 历史回溯） ============================
 * 多维过滤 + 分页。数据范围由 allianceCtx 决定（requireAuth 注入登录账号所属同盟）。
 * 相对「胜负」按我方同盟逐行判定，故在 SQL 过滤之后再在内存里筛。
 */
exports.getBattleSearch = (opts) => {
  const o = opts || {};
  const where = [];
  const params = [];
  if (o.union) { where.push('(attack_union_name LIKE ? OR defend_union_name LIKE ?)'); params.push('%' + o.union + '%', '%' + o.union + '%'); }
  if (o.hero) { where.push('(hero_names LIKE ?)'); params.push('%' + o.hero + '%'); }
  if (o.player) { where.push('(attack_name LIKE ? OR defend_name LIKE ?)'); params.push('%' + o.player + '%', '%' + o.player + '%'); }
  if (o.dateFrom) { where.push('IFNULL(time_str,"") >= ?'); params.push(String(o.dateFrom)); }
  if (o.dateTo) { where.push('IFNULL(time_str,"") <= ?'); params.push(String(o.dateTo)); }
  if (o.onlyPvp) {
    where.push('is_ai=0 AND is_city=0 AND IFNULL(attack_union_name,"")<>"" AND IFNULL(defend_union_name,"")<>"" AND attack_union_name<>defend_union_name');
  }
  if (o.winner === 'attack' || o.winner === 'defend') {
    const codes = o.winner === 'attack' ? Array.from(WIN_RESULTS) : Array.from(LOSE_RESULTS);
    where.push('result IN (' + codes.join(',') + ')');
  }
  const sqlWhere = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  const store = allianceCtx.getStore();
  const aid = store && store.aid;
  const union = aid ? allianceUnionName(aid) : '';
  const limit = Math.min(500, Math.max(1, Number(o.limit) || 50));
  const offset = Math.max(0, Number(o.offset) || 0);

  const candSql = `SELECT * FROM battle_report_other ${sqlWhere} ORDER BY IFNULL(time_str,'') ${o.sort === 'time_asc' ? 'ASC' : 'DESC'}`;
  let rows = all(candSql, ...params);

  let filteredByOutcome = false;
  if ((o.outcome === 'win' || o.outcome === 'lose' || o.outcome === 'draw') && union) {
    filteredByOutcome = true;
    const want = o.outcome;
    rows = rows.filter(r => {
      const side = ourSideOf(r, union);
      return side && outcomeOf(Number(r.result), side) === want;
    });
  }

  const total = rows.length;
  const page = rows.slice(offset, offset + limit);

  const out = page.map(r => {
    const atk = parseHeroJson(r.attack_hero).map(h => h.name).filter(Boolean);
    const def = parseHeroJson(r.defend_hero).map(h => h.name).filter(Boolean);
    let x = r.x_coord != null ? Number(r.x_coord) : null;
    let y = r.y_coord != null ? Number(r.y_coord) : null;
    let wid = null;
    if (r.battle_extra) {
      try {
        const ex = bec.decode(r.battle_extra) || {};
        wid = ex.wid || null;
        const xy = widToXY(ex.wid);
        if (xy) { if (x == null) x = xy[0]; if (y == null) y = xy[1]; }
      } catch (e) { /* ignore */ }
    }
    const side = union ? ourSideOf(r, union) : null;
    const oc = side ? outcomeOf(Number(r.result), side) : null;
    return {
      id: r.id, battleId: r.battle_id, time: r.time_str,
      attackName: r.attack_name, defendName: r.defend_name,
      attackUnion: r.attack_union_name, defendUnion: r.defend_union_name,
      result: r.result, outcome: oc, ourSide: side,
      attackHeroes: atk, defendHeroes: def,
      x, y, wid,
      attackHp: r.attack_hp, attackNow: r.attack_now, defendHp: r.defend_hp, defendNow: r.defend_now,
      isPvp: (Number(r.is_ai) || 0) === 0 && (Number(r.is_city) || 0) === 0
    };
  });

  return { rows: out, total, limit, offset, union, filteredByOutcome };
};

/* ============================ 作战标注 / 协作层 ============================
 * 按同盟分库的地图标注：坐标点 + 文字 + 作者，用于指挥、分派、评论。
 * 表在每个同盟库里按需创建。
 */
const MAP_ANNOTATION_SQL = `CREATE TABLE IF NOT EXISTS map_annotations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  alliance_id INTEGER NOT NULL,
  x INTEGER, y INTEGER, wid INTEGER,
  kind TEXT DEFAULT 'note',
  text TEXT,
  author TEXT,
  color TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
)`;
function ensureMapAnnotations(aid) {
  try { runA(Number(aid), MAP_ANNOTATION_SQL); } catch (e) { /* ignore */ }
}
exports.currentAid = () => { const s = allianceCtx.getStore(); return s && s.aid; };
exports.currentUid = () => { const s = allianceCtx.getStore(); return Number(s && s.uid) || 0; };
exports.listMapAnnotations = (aid, opts) => {
  ensureMapAnnotations(aid);
  const rows = allA(Number(aid), 'SELECT * FROM map_annotations ORDER BY id DESC');
  return rows.map(r => ({ id: r.id, x: r.x, y: r.y, wid: r.wid, kind: r.kind, text: r.text, author: r.author, color: r.color, createdAt: r.created_at }));
};
exports.addMapAnnotation = (aid, data) => {
  ensureMapAnnotations(aid);
  const x = data.x != null ? Number(data.x) : null;
  const y = data.y != null ? Number(data.y) : null;
  const wid = data.wid != null ? Number(data.wid)
    : (x != null && y != null ? (x * 10000 + y) : null);
  runA(Number(aid),
    'INSERT INTO map_annotations (alliance_id,x,y,wid,kind,text,author,color) VALUES (?,?,?,?,?,?,?,?)',
    Number(aid), x, y, wid, String(data.kind || 'note').slice(0, 16),
    String(data.text || '').slice(0, 500), String(data.author || '').slice(0, 60),
    data.color || '#e67e22');
  const row = getA(Number(aid), 'SELECT MAX(id) AS i FROM map_annotations');
  return { id: Number((row && row.i) || 0) };
};
exports.deleteMapAnnotation = (aid, id) => {
  ensureMapAnnotations(aid);
  runA(Number(aid), 'DELETE FROM map_annotations WHERE id = ? AND alliance_id = ?', Number(id), Number(aid));
  return { ok: true };
};

/* ============================ 全服队伍概览 ============================
 * 「队伍」的身份只看武将组合：同名武将不论兵种/阵营后缀（文鸯|骑|晋 与
 * 文鸯|步|魏 视为同一武将）、不论站位顺序、不论战法配置，都算同一支队伍。
 * 战法差异当作同一队伍的「配置版本」，排行榜默认展示出场次数最多的那一版。
 *
 * 数据源是各同盟独立库 alliance_data/<aid>.sqlite 的 battle_report_other，
 * 即「全服所有数据获取到的战报」，这里刻意不做同盟隔离。
 */
const SERVER_TEAM_TTL = 120 * 1000;
let _srvTeamCache = { at: 0, battles: [], files: 0 };

function heroBaseName(n) { return String(n == null ? '' : n).split('|')[0].trim(); }

/** 队伍组合键：武将基础名排序后拼接（位置无关） */
function serverTeamKey(heroes) {
  const names = [];
  for (const h of heroes || []) {
    const b = h && heroBaseName(h.name);
    if (b) names.push(b);
  }
  if (!names.length) return '';
  names.sort();
  return names.join('|');
}

/** 战法配置签名：按武将名排序，拼三个战法的名字（只算战法，不算宝物） */
function serverTeamSig(heroes) {
  return (heroes || []).slice()
    .sort((a, b) => heroBaseName(a && a.name).localeCompare(heroBaseName(b && b.name), 'zh'))
    .map((h) => [1, 2, 3].map((i) => {
      const s = h && h['skill' + i + 'Name'];
      return s ? (heroBaseName(s) || String(s)) : '-';
    }).join('/'))
    .join(' | ');
}

const POS_ORDER = { '大营': 3, '中军': 2, '前锋': 1 };
function teamDisplayOf(heroes, fallbackNames) {
  const hs = (heroes || []).filter((h) => h && h.name);
  if (hs.length === 3) {
    return hs.slice().sort((x, y) => (POS_ORDER[y.posName] || 0) - (POS_ORDER[x.posName] || 0))
      .map((h) => heroBaseName(h.name)).join(' / ');
  }
  return (fallbackNames || []).join(' / ');
}

function teamTroops(heroes) {
  let n = 0;
  for (const h of heroes || []) n += Number(h && (h.fullSoldier || h.curSoldier)) || 0;
  return n;
}
function teamAvgLevel(heroes) {
  if (!heroes || !heroes.length) return 0;
  let n = 0;
  for (const h of heroes) n += Number(h && h.level) || 0;
  return n / heroes.length;
}

/** 读取全部同盟库的战报（带 120 秒缓存，页面反复排序/翻页不重复扫库） */
function loadServerBattles(force) {
  if (!force && _srvTeamCache.battles.length && Date.now() - _srvTeamCache.at < SERVER_TEAM_TTL) {
    return _srvTeamCache;
  }
  const nameMap = new Map();
  try { for (const r of all('SELECT id, name FROM alliances')) nameMap.set(Number(r.id), String(r.name || '')); } catch (e) { /* ignore */ }
  let entries = [];
  try { entries = Array.from(listAllianceFiles().entries()); } catch (e) { entries = []; }
  const battles = [];
  for (const [aid, f] of entries) {
    let adb = null;
    try { adb = new SQL.Database(new Uint8Array(dbcodec.readDbFileSync(path.join(ALLIANCE_DIR, f)))); } catch (e) { continue; }
    try {
      const res = adb.exec(`SELECT attack_name, attack_union_name, attack_hero,
        defend_name, defend_union_name, defend_hero, result, time_str,
        IFNULL(is_ai,0), IFNULL(is_city,0) FROM battle_report_other`);
      if (res && res[0] && res[0].values) {
        for (const v of res[0].values) {
          if (Number(v[8]) || Number(v[9])) continue;   // AI 守军 / 攻城守军不算队伍样本
          const A = parseHeroJson(v[2]);
          const B = parseHeroJson(v[5]);
          if (A.length !== 3 && B.length !== 3) continue;
          battles.push({
            aid,
            alliance: nameMap.get(aid) || ('同盟 ' + aid),
            time: String(v[7] || ''),
            result: Number(v[6]),
            A: { player: String(v[0] || ''), union: String(v[1] || ''), heroes: A },
            B: { player: String(v[3] || ''), union: String(v[4] || ''), heroes: B }
          });
        }
      }
    } catch (e) { /* 老库缺列就跳过这一个库 */ }
    finally { try { adb.close(); } catch (e) { /* ignore */ } }
  }
  _srvTeamCache = { at: Date.now(), battles, files: entries.length };
  return _srvTeamCache;
}
exports.loadServerBattles = loadServerBattles;

/** 汇总：每支武将组合的出场、胜负、战法版本 */
function aggregateServerTeams() {
  const { battles, files } = loadServerBattles();
  const map = new Map();
  for (const b of battles) {
    const sides = [['attack', b.A], ['defend', b.B]];
    for (const pair of sides) {
      const side = pair[0];
      const s = pair[1];
      if (!s || !s.heroes || s.heroes.length !== 3) continue;
      const outcome = outcomeOf(b.result, side);
      if (!outcome) continue;
      const key = serverTeamKey(s.heroes);
      if (!key || key.split('|').length !== 3) continue;
      let t = map.get(key);
      if (!t) {
        t = {
          key, names: key.split('|'), battles: 0, win: 0, draw: 0, lose: 0,
          troops: 0, levels: 0, players: new Set(), alliances: new Set(),
          variants: new Map(), lastTime: '', firstTime: ''
        };
        map.set(key, t);
      }
      t.battles++;
      t[outcome]++;
      t.troops += teamTroops(s.heroes);
      t.levels += teamAvgLevel(s.heroes);
      if (s.player) t.players.add(s.player);
      t.alliances.add(b.aid);
      if (b.time > t.lastTime) t.lastTime = b.time;
      if (!t.firstTime || b.time < t.firstTime) t.firstTime = b.time;

      const sig = serverTeamSig(s.heroes);
      let v = t.variants.get(sig);
      if (!v) { v = { sig, battles: 0, win: 0, draw: 0, lose: 0, heroes: s.heroes, lastTime: '' }; t.variants.set(sig, v); }
      v.battles++;
      v[outcome]++;
      if (b.time >= v.lastTime) { v.lastTime = b.time; v.heroes = s.heroes; }  // 同配置取最新一版，等级/宝物更贴近现在
    }
  }

  const rows = [];
  for (const t of map.values()) {
    const variants = [...t.variants.values()].sort((a, b) => b.battles - a.battles);
    const best = variants[0] || { battles: 0, heroes: [], lastTime: '' };
    const bt = t.battles || 0;
    rows.push({
      key: t.key,
      names: t.names,
      display: teamDisplayOf(best.heroes, t.names),
      battles: bt,
      win: t.win, draw: t.draw, lose: t.lose,
      winRate: bt ? Math.round((t.win / bt) * 1000) / 10 : 0,
      drawRate: bt ? Math.round((t.draw / bt) * 1000) / 10 : 0,
      loseRate: bt ? Math.round((t.lose / bt) * 1000) / 10 : 0,
      avgTroops: bt ? Math.round(t.troops / bt) : 0,
      avgLevel: bt ? Math.round((t.levels / bt) * 10) / 10 : 0,
      players: t.players.size,
      alliances: t.alliances.size,
      variantCount: variants.length,
      tactics: (best.heroes || []).map((h) => ({
        posName: h.posName || '',
        name: heroBaseName(h.name),
        level: Number(h.level) || 0,
        skills: [1, 2, 3].map((i) => (h['skill' + i + 'Name'] ? heroBaseName(h['skill' + i + 'Name']) : '')).filter(Boolean),
        gear: h.gearName ? heroBaseName(h.gearName) : ''
      })),
      heroes: best.heroes || [],
      bestBattles: best.battles,
      bestRate: bt ? Math.round((best.battles / bt) * 1000) / 10 : 0,
      bestLastTime: best.lastTime || '',
      lastTime: t.lastTime,
      firstTime: t.firstTime
    });
  }
  return { rows, totals: { battles: battles.length, teams: rows.length, alliances: files } };
}

/** 全服队伍排行榜 */
exports.getServerTeamOverview = (opts) => {
  opts = opts || {};
  const keyword = String(opts.keyword || '').trim();
  const minBattles = Math.max(0, Number(opts.minBattles) || 0);
  const minWinRate = Math.max(0, Number(opts.minWinRate) || 0);
  const sort = String(opts.sort || 'battles');
  const { rows, totals } = aggregateServerTeams();
  let list = rows.filter((r) => r.battles >= Math.max(1, minBattles));
  if (minWinRate) list = list.filter((r) => r.winRate >= minWinRate);
  if (keyword) {
    const kw = keyword.toLowerCase();
    list = list.filter((r) => r.display.toLowerCase().includes(kw) ||
      r.tactics.some((t) => t.skills.some((s) => s.toLowerCase().includes(kw))));
  }
  const cmp = {
    battles: (a, b) => b.battles - a.battles || b.winRate - a.winRate,
    winRate: (a, b) => b.winRate - a.winRate || b.battles - a.battles,
    troops: (a, b) => b.avgTroops - a.avgTroops || b.battles - a.battles,
    level: (a, b) => b.avgLevel - a.avgLevel || b.battles - a.battles,
    recent: (a, b) => String(b.lastTime).localeCompare(String(a.lastTime))
  }[sort] || ((a, b) => b.battles - a.battles);
  list.sort(cmp);
  const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100));
  const offset = Math.max(0, Number(opts.offset) || 0);
  return {
    generatedAt: new Date().toISOString(),
    totals: { battles: totals.battles, teams: totals.teams, alliances: totals.alliances, matched: list.length },
    teams: list.slice(offset, offset + limit).map((r, i) => Object.assign({ rank: offset + i + 1 }, r))
  };
};

/** 某支队伍的「阵容对位」：全服范围内用它打过谁、胜率多少 */
exports.getServerTeamMatchup = (key, opts) => {
  opts = opts || {};
  const target = String(key || '').trim();
  if (!target) return { key: '', team: null, counters: [] };
  const { battles } = loadServerBattles();
  const minBattles = Math.max(1, Number(opts.minBattles) || 2);
  const stat = new Map();
  const targetInfo = { battles: 0, win: 0, draw: 0, lose: 0, troops: 0, levels: 0, variants: new Map(), players: new Set(), lastTime: '' };

  const put = (heroes, outcome, time) => {
    const k = serverTeamKey(heroes);
    if (!k || k.split('|').length !== 3) return;
    let s = stat.get(k);
    if (!s) { s = { key: k, names: k.split('|'), battles: 0, win: 0, draw: 0, lose: 0, troops: 0, levels: 0, variants: new Map(), players: new Set(), lastTime: '' }; stat.set(k, s); }
    s.battles++;
    s[outcome]++;
    s.troops += teamTroops(heroes);
    s.levels += teamAvgLevel(heroes);
    if (time > s.lastTime) s.lastTime = time;
    const sig = serverTeamSig(heroes);
    let v = s.variants.get(sig);
    if (!v) { v = { battles: 0, heroes, lastTime: '' }; s.variants.set(sig, v); }
    v.battles++;
    if (time >= v.lastTime) { v.lastTime = time; v.heroes = heroes; }
  };

  for (const b of battles) {
    const aKey = b.A && b.A.heroes && b.A.heroes.length === 3 ? serverTeamKey(b.A.heroes) : '';
    const bKey = b.B && b.B.heroes && b.B.heroes.length === 3 ? serverTeamKey(b.B.heroes) : '';
    const enemyOfB = outcomeOf(b.result, 'defend');
    const enemyOfA = outcomeOf(b.result, 'attack');
    if (aKey === target && bKey && enemyOfB) put(b.B.heroes, enemyOfB, b.time);
    if (bKey === target && aKey && enemyOfA) put(b.A.heroes, enemyOfA, b.time);
    if (aKey === target) {
      const o = outcomeOf(b.result, 'attack');
      if (o) {
        targetInfo.battles++; targetInfo[o]++;
        targetInfo.troops += teamTroops(b.A.heroes);
        targetInfo.levels += teamAvgLevel(b.A.heroes);
        if (b.A.player) targetInfo.players.add(b.A.player);
        if (b.time > targetInfo.lastTime) targetInfo.lastTime = b.time;
        const sig = serverTeamSig(b.A.heroes);
        let v = targetInfo.variants.get(sig);
        if (!v) { v = { battles: 0, heroes: b.A.heroes, lastTime: '' }; targetInfo.variants.set(sig, v); }
        v.battles++;
        if (b.time >= v.lastTime) { v.lastTime = b.time; v.heroes = b.A.heroes; }
      }
    }
    if (bKey === target) {
      const o = outcomeOf(b.result, 'defend');
      if (o) {
        targetInfo.battles++; targetInfo[o]++;
        targetInfo.troops += teamTroops(b.B.heroes);
        targetInfo.levels += teamAvgLevel(b.B.heroes);
        if (b.B.player) targetInfo.players.add(b.B.player);
        if (b.time > targetInfo.lastTime) targetInfo.lastTime = b.time;
        const sig = serverTeamSig(b.B.heroes);
        let v = targetInfo.variants.get(sig);
        if (!v) { v = { battles: 0, heroes: b.B.heroes, lastTime: '' }; targetInfo.variants.set(sig, v); }
        v.battles++;
        if (b.time >= v.lastTime) { v.lastTime = b.time; v.heroes = b.B.heroes; }
      }
    }
  }

  const finalize = (s) => {
    const variants = [...s.variants.values()].sort((a, b) => b.battles - a.battles);
    const best = variants[0] || { battles: 0, heroes: [] };
    const bt = s.battles || 0;
    return {
      key: s.key,
      names: s.names,
      display: teamDisplayOf(best.heroes, s.names),
      battles: bt,
      win: s.win, draw: s.draw, lose: s.lose,
      winRate: bt ? Math.round((s.win / bt) * 1000) / 10 : 0,
      avgTroops: bt ? Math.round(s.troops / bt) : 0,
      avgLevel: bt ? Math.round((s.levels / bt) * 10) / 10 : 0,
      players: s.players ? s.players.size : 0,
      variantCount: variants.length,
      lastTime: s.lastTime,
      bestBattles: best.battles,
      tactics: (best.heroes || []).map((h) => ({
        posName: h.posName || '',
        name: heroBaseName(h.name),
        level: Number(h.level) || 0,
        skills: [1, 2, 3].map((i) => (h['skill' + i + 'Name'] ? heroBaseName(h['skill' + i + 'Name']) : '')).filter(Boolean),
        gear: h.gearName ? heroBaseName(h.gearName) : ''
      })),
      heroes: best.heroes || []
    };
  };

  targetInfo.key = target;
  targetInfo.names = target.split('|');
  const team = finalize(targetInfo);
  const counters = [...stat.values()]
    .filter((s) => s.key !== target)
    .map(finalize)
    .filter((s) => s.battles >= minBattles)
    .sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);
  return {
    team,
    counters: counters.slice(0, 60),
    countersAll: counters.length,
    note: '对位胜率是从「另一方」视角统计的：即用这支队伍去打目标队伍时的胜负。'
  };
};

exports.outcomeOf = outcomeOf;
exports.heroTeamKey = heroTeamKey;

/** 数据接入体检：成员 / 队伍 / 坐标 / 战报 四类覆盖 + 待办清单
 *
 * 数据端最常见的故障不是「全挂」而是「少抓了一个团」—— 人数从 379 掉到 340，
 * 但看板上其他数字都还正常，没人会发现。这张表专门用来暴露这种缺口。
 */
exports.getHomeHealth = () => {
  const pad = (n) => (n < 10 ? '0' : '') + n;
  const fmt = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' '
    + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  const now = new Date();
  const d7 = new Date(now.getTime() - 7 * 86400000);

  const one = (sql, ...args) => { try { return Number((get(sql, ...args) || {}).n) || 0; } catch (e) { return 0; } };
  const many = (sql, ...args) => { try { return all(sql, ...args) || []; } catch (e) { return []; } };

  // 成员名单（最近一次快照）
  let snapDate = null;
  try { snapDate = latestCleanSnapDate() || null; } catch (e) {}
  const members = many('SELECT name, group_name, wu FROM team_user WHERE snap_date = ? AND IFNULL(name,\'\') <> \'\'', snapDate);
  const memberNames = new Set(members.map(m => String(m.name).trim()));

  // 有阵容档案的人（player_team 里出现过的本盟成员）
  const teamNames = new Set();
  many('SELECT DISTINCT role_name FROM player_team WHERE IFNULL(role_name,\'\') <> \'\' LIMIT 5000')
    .forEach(r => teamNames.add(String(r.role_name).trim()));

  // 有坐标的人（主公簿 index_xy / location）
  const coordNames = new Set();
  many("SELECT role_name, index_xy, location FROM player_info WHERE IFNULL(role_name,'') <> '' LIMIT 5000")
    .forEach(r => {
      const xy = String(r.index_xy || '') + String(r.location || '');
      if (/\d+\s*[,:，]\s*\d+/.test(xy) || /^\d{3,}$/.test(xy)) coordNames.add(String(r.role_name).trim());
    });

  // 最近 7 天打过仗的人
  const battleNames = new Set();
  many(`SELECT DISTINCT IFNULL(attack_name,'') AS a, IFNULL(defend_name,'') AS d
          FROM battle_report_other
         WHERE IFNULL(time_str,'') >= ?`, fmt(d7)).forEach(r => {
    if (r.a) battleNames.add(String(r.a).trim());
    if (r.d) battleNames.add(String(r.d).trim());
  });

  const total = memberNames.size;
  const hasTeam = Array.from(memberNames).filter(n => teamNames.has(n)).length;
  const hasCoord = Array.from(memberNames).filter(n => coordNames.has(n)).length;
  const hasBattle = Array.from(memberNames).filter(n => battleNames.has(n)).length;

  // 待办：缺坐标 / 7 天零战报 / 名单断档
  const todo = [];
  const noCoord = Array.from(memberNames).filter(n => !coordNames.has(n));
  const noBattle = Array.from(memberNames).filter(n => !battleNames.has(n));
  if (noCoord.length) {
    todo.push({
      key: 'coord', level: noCoord.length > total * 0.3 ? 'warn' : 'info',
      title: noCoord.length + ' 名成员缺坐标',
      detail: '数据端进入这些成员的主公簿后会自动补齐',
      names: noCoord.slice(0, 20)
    });
  }
  if (noBattle.length) {
    todo.push({
      key: 'battle', level: noBattle.length > total * 0.6 ? 'warn' : 'info',
      title: noBattle.length + ' 名成员近 7 天没有战报',
      detail: '可能是没参战，也可能是该团的战报没上报上来',
      names: noBattle.slice(0, 20)
    });
  }
  const lastBattle = (get('SELECT MAX(time_str) AS t FROM battle_report_other') || {}).t || null;
  if (lastBattle) {
    const gapH = (Date.now() - new Date(String(lastBattle).replace(' ', 'T')).getTime()) / 3600000;
    if (gapH > 48) {
      todo.push({
        key: 'stale', level: 'warn',
        title: '战报已 ' + Math.round(gapH) + ' 小时没有新增',
        detail: '最近一封战报：' + lastBattle + '，建议检查数据端是否还在运行'
      });
    }
  }
  if (!total) {
    todo.push({ key: 'empty', level: 'warn', title: '还没有成员名单快照', detail: '打开数据端跑一次，等成员名单（cmd 103）下发' });
  }

  let clients = [];
  try {
    clients = (all('SELECT client_id, last_seen, packet_count, cmds, tu_stat FROM pcap_session ORDER BY last_seen DESC LIMIT 6') || [])
      .map(c => ({
        clientId: c.client_id, lastSeen: c.last_seen,
        packets: Number(c.packet_count) || 0,
        cmds: String(c.cmds || '').slice(0, 120),
        tuStat: String(c.tu_stat || '').slice(0, 120)
      }));
  } catch (e) {}
  const errCount = one("SELECT COUNT(*) AS n FROM client_errors WHERE IFNULL(created_at,'') >= ?", fmt(d7));

  return {
    snapshot: snapDate,
    coverage: {
      members: total,
      teams: hasTeam,
      coords: hasCoord,
      battles: hasBattle
    },
    todo: todo.slice(0, 4),
    clients,
    clientErrors7d: errCount,
    lastBattle,
    lastTeamPush: (get('SELECT MAX(updated_at) AS t FROM team_user') || {}).t || null,
    generatedAt: fmt(now)
  };
};

/** 数据端 / 数据接入状态 */
exports.getIngestStatus = () => {
  const sessions = all('SELECT * FROM pcap_session ORDER BY last_seen DESC LIMIT 20');
  const now = Date.now();
  const online = sessions.filter((s) => {
    const t = new Date(String(s.last_seen || '').replace(' ', 'T')).getTime();
    return Number.isFinite(t) && now - t < 120000;
  });
  const last = sessions[0] || null;
  const snapCount = get('SELECT COUNT(DISTINCT snap_date) AS c FROM team_user') || { c: 0 };

  return {
    onlineClients: online.length,
    totalClients: sessions.length,
    lastSeen: last ? last.last_seen : null,
    lastClient: last ? last.client_id : null,
    // 最近一次上报里客户端收到过的指令统计，用来确认成员名单（103）有没有下来
    lastCmds: last ? (last.cmds || '') : '',
    // 客户端自己报的成员名单解析情况：收到几帧、解析几行、卡在哪
    lastTuStat: last ? (last.tu_stat || '') : '',
    snapshotDays: snapCount.c || 0,
    clients: sessions.slice(0, 5),
  };
};

/* ==================================================================
 * 同步层 v2 —— 全局水位 / 幂等收据 / 字段级 merge / 增量拉取
 * ------------------------------------------------------------------
 * 三张全局表都在主库（不在 ALLIANCE_TABLES 里，routeConn 自动落主库）：
 *   sync_clock     全局单调递增发号器
 *   sync_receipts  (client_id, client_seq) 幂等收据，断网重传直接回原结果
 *   sync_watermark 每客户端每同盟每表的拉取水位
 * 业务表在同盟库，靠 COLUMN_ADDITIONS 补的 4 列参与同步。
 * ================================================================== */
function syncInitTables() {
  run(`CREATE TABLE IF NOT EXISTS sync_clock (
        k TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0)`);
  run(`INSERT OR IGNORE INTO sync_clock (k, seq) VALUES ('main', 0)`);
  run(`CREATE TABLE IF NOT EXISTS sync_receipts (
        client_id TEXT NOT NULL, client_seq TEXT NOT NULL, aid INTEGER,
        result_json TEXT, created_at TEXT,
        PRIMARY KEY (client_id, client_seq))`);
  run(`CREATE TABLE IF NOT EXISTS sync_watermark (
        client_id TEXT NOT NULL, aid INTEGER NOT NULL, table_name TEXT NOT NULL,
        last_seq INTEGER DEFAULT 0, updated_at TEXT,
        PRIMARY KEY (client_id, aid, table_name))`);
  run(`CREATE INDEX IF NOT EXISTS ix_sync_receipt_created ON sync_receipts(created_at)`);
  // 【2026-11-28 个人库⇄同盟库同步】入盟迁移游标：记每张表已迁到个人库的哪个 id，
  // 断点续迁 + 重跑幂等（mergeUpsert 按业务键认领，重复迁移只会 skip）。
  run(`CREATE TABLE IF NOT EXISTS personal_migration (
        user_id INTEGER NOT NULL, table_name TEXT NOT NULL,
        last_id INTEGER DEFAULT 0, merged INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0,
        updated_at TEXT,
        PRIMARY KEY (user_id, table_name))`);
  // 每张同步表的 sync_seq 索引：pull 是 WHERE sync_seq > ?，几万行全表扫会拖垮云端。
  // 这些表都在**同盟库**，必须用 runA 显式建到每个 <aid>.sqlite 上；
  // 只跑 run() 会落主库（主库里只是空壳），同盟库反而没有索引。
  const aids = all('SELECT id FROM alliances').map(r => Number(r.id)).filter(Boolean);
  for (const aid of aids) {
    for (const t of SYNC_TABLES) {
      try { runA(aid, `CREATE INDEX IF NOT EXISTS ix_${t}_sync_seq ON ${t}(sync_seq)`); }
      catch (_) { /* 表还没建或列还没补 */ }
    }
  }
}

/** 发号。sql.js 是内存库、Node 单线程，同事务内 UPDATE + SELECT 即可，不会并发撞号。 */
function nextSyncSeq() {
  run(`INSERT OR IGNORE INTO sync_clock (k, seq) VALUES ('main', 0)`);
  run(`UPDATE sync_clock SET seq = seq + 1 WHERE k = 'main'`);
  const r = get(`SELECT seq FROM sync_clock WHERE k = 'main'`);
  return Number((r && r.seq) || 0);
}
function currentSyncSeq() {
  const r = get(`SELECT seq FROM sync_clock WHERE k = 'main'`);
  return Number((r && r.seq) || 0);
}

const isBlank = (v) => v === null || v === undefined || v === '' ;
const toSnake = (k) => String(k).replace(/([A-Z])/g, '_$1').toLowerCase();
const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/;

function tableColumns(table) {
  return all(`PRAGMA table_info(${table})`).map(r => r.name);
}

/** 把上行数据（camelCase 或 snake_case）规整成「真实存在的列名 -> 值」。 */
function normalizeSyncRow(table, input, cols) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    const c = toSnake(k);
    if (!cols.includes(c)) continue;
    if (c === 'id' || c === 'sync_seq' || c === 'source_client' || c === 'deleted_at') continue;
    // 大 JSON 字段：如果客户端给的是对象，序列化成字符串（与 WS 通道口径一致）
    out[c] = (v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Uint8Array))
      ? JSON.stringify(v) : v;
  }
  return out;
}

function findByKeys(table, keys, row, extraWhere) {
  if (!keys || !keys.length) return null;
  const parts = [], args = [];
  for (const k of keys) {
    const v = row[k];
    if (v === undefined) return null;   // 业务键缺一不可，否则会认领错行
    parts.push(`IFNULL(${k},'') = ?`);
    args.push(isBlank(v) ? '' : String(v));
  }
  const sql = `SELECT * FROM ${table} WHERE ${parts.join(' AND ')}${extraWhere ? ' AND ' + extraWhere : ''} LIMIT 1`;
  return get(sql, args);
}

/**
 * 字段级 upsert：云端「保留最新 + 自动补全」的唯一入口。
 * @param {string} table 白名单内的表名
 * @param {object} row   业务行（camelCase 也行）
 * @param {object} opts  { keys, fallbackKeys, fallbackWhere, sourceClient, updatedAt, incomingSeq, seq }
 * @returns {{action:'insert'|'merge'|'skip', id:number, seq:number, changed:number}}
 */
/* ================== 悬浮窗展示投影（2026-11-29 恢复共享展示） ==================
 * 战报/队伍按账号分库存储（防污染不变），但「坐标面板披露 / 战场监控」这些
 * 看敌方的展示面需要全量数据 —— 分库后披露只能读到请求者自己库里的（用户实测
 * 「坐标面板披露只能读自己的」）。每条 battle_report_other / player_team 入库时
 * 往主库投一份精简行，展示面只读主库投影表：存储隔离不变，展示恢复全量。 */
let _overlayTblReady = false;
function ensureOverlayTables() {
  if (_overlayTblReady) return;
  db.run(`CREATE TABLE IF NOT EXISTS overlay_recent_battles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    src_aid INTEGER, src_uid INTEGER,
    battle_id TEXT, attack_name TEXT, defend_name TEXT,
    attack_union_name TEXT, defend_union_name TEXT,
    result TEXT, time_str TEXT, battle_extra TEXT, is_ai INTEGER DEFAULT 0
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS ix_orb_time ON overlay_recent_battles(time_str, id)`);
  db.run(`CREATE TABLE IF NOT EXISTS overlay_recent_teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    src_aid INTEGER, src_uid INTEGER,
    role_name TEXT, team_key TEXT, level_max INTEGER, hero_names TEXT
  )`);
  _overlayTblReady = true;
}
/** 直接写主库（绕过库路由）：投影/审计类表用。失败不抛——投影绝不影响入库主流程 */
function mainRun(sql, ...rest) {
  try {
    const np = normalizeParams(rest);
    const { sql: ns, paramsObj } = np.alreadyConverted
      ? { sql, paramsObj: np.converted } : convertPlaceholders(sql, np.values);
    db.run(ns, paramsObj);
    schedulePersist();
  } catch (e) { /* ignore */ }
}
function mainGet(sql, ...rest) {
  try {
    const np = normalizeParams(rest);
    const { sql: ns, paramsObj } = np.alreadyConverted
      ? { sql, paramsObj: np.converted } : convertPlaceholders(sql, np.values);
    const stmt = db.prepare(ns);
    try { stmt.bind(paramsObj); if (stmt.step()) return stmt.getAsObject() || null; return null; }
    finally { stmt.free(); }
  } catch (e) { return null; }
}
function projectOverlayRow(table, norm) {
  if (table !== 'battle_report_other' && table !== 'player_team') return;
  try {
    ensureOverlayTables();
    const ctx = allianceCtx.getStore() || {};
    const aid = Number(ctx.aid) || 0, uid = Number(ctx.uid) || 0;
    if (table === 'battle_report_other') {
      const bid = String(norm.battle_id || '');
      const an = String(norm.attack_name || ''), dn = String(norm.defend_name || '');
      const ts = String(norm.time_str || '');
      const hit = mainGet(`SELECT id FROM overlay_recent_battles
        WHERE IFNULL(battle_id,'') = ? AND IFNULL(attack_name,'') = ?
          AND IFNULL(defend_name,'') = ? AND IFNULL(time_str,'') = ?`, bid, an, dn, ts);
      if (hit && hit.id != null) {
        mainRun(`UPDATE overlay_recent_battles SET battle_extra = ?, result = ?, is_ai = ? WHERE id = ?`,
          norm.battle_extra || '', norm.result || '', Number(norm.is_ai) || 0, hit.id);
      } else {
        mainRun(`INSERT INTO overlay_recent_battles
          (src_aid, src_uid, battle_id, attack_name, defend_name, attack_union_name, defend_union_name, result, time_str, battle_extra, is_ai)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          aid, uid, bid, an, dn, norm.attack_union_name || '', norm.defend_union_name || '',
          norm.result || '', ts, norm.battle_extra || '', Number(norm.is_ai) || 0);
        // 环形清理：投影表只留最近 1200 条，防止无限膨胀
        mainRun(`DELETE FROM overlay_recent_battles
          WHERE id <= (SELECT MAX(id) FROM overlay_recent_battles) - 1200`);
      }
    } else {
      const rn = String(norm.role_name || ''), tk = String(norm.team_key || '');
      const hit = mainGet(`SELECT id FROM overlay_recent_teams WHERE role_name = ? AND team_key = ?`, rn, tk);
      if (hit && hit.id != null) {
        mainRun(`UPDATE overlay_recent_teams SET level_max = ?, hero_names = ? WHERE id = ?`,
          Number(norm.level_max) || 0, norm.hero_names || '', hit.id);
      } else {
        mainRun(`INSERT INTO overlay_recent_teams (src_aid, src_uid, role_name, team_key, level_max, hero_names)
          VALUES (?,?,?,?,?,?)`, aid, uid, rn, tk, Number(norm.level_max) || 0, norm.hero_names || '');
        mainRun(`DELETE FROM overlay_recent_teams
          WHERE id <= (SELECT MAX(id) FROM overlay_recent_teams) - 400`);
      }
    }
  } catch (e) { /* ignore */ }
}

function mergeUpsert(table, row, opts) {
  if (!SAFE_IDENT.test(table) || !SYNC_TABLES.includes(table)) {
    throw new Error('不允许同步的表: ' + table);
  }
  const o = opts || {};
  const cols = tableColumns(table);
  if (!cols.length) throw new Error('表不存在: ' + table);
  const norm = normalizeSyncRow(table, row, cols);
  const keys = o.keys || SYNC_KEYS[table] || ['id'];
  let existing = findByKeys(table, keys, norm);
  // 历史行认领：升级前的战报没有 battle_id，用旧键找到后合并进去，而不是插一条重复的
  if (!existing && o.fallbackKeys) {
    existing = findByKeys(table, o.fallbackKeys, norm, o.fallbackWhere);
  }
  const src = String(o.sourceClient || 'ws').slice(0, 64);
  const serverNow = new Date().toISOString().replace('T', ' ').slice(0, 19);
  // 客户端自带的时间戳只用于「谁更新谁赢」的比较，不直接当落盘的 updated_at：
  // 旧版本重传不能把水位时间往回拨。
  const clientTs = String(o.updatedAt || norm.updated_at || '');

  if (!existing) {
    const seq = o.seq != null ? Number(o.seq) : nextSyncSeq();
    const names = Object.keys(norm);
    const payload = { ...norm, sync_seq: seq, updated_at: (clientTs || serverNow), source_client: src };
    const allNames = Object.keys(payload);
    run(`INSERT INTO ${table} (${allNames.join(',')}) VALUES (${allNames.map(() => '?').join(',')})`,
      allNames.map(k => payload[k] == null ? null : payload[k]));
    const id = lastInsertRowid();
    projectOverlayRow(table, payload);
    return { action: 'insert', id, seq, changed: names.length };
  }

  // 两边都有值时，谁更新谁赢；没有时间戳就以「最新一次上传」为准。
  // clientTs 必须参与比较：older 版本重传（断网补传/老客户端）不能覆盖云端较新的字段。
  const oldTs = String(existing.updated_at || '');
  const newer = (oldTs && clientTs)
    ? clientTs >= oldTs
    : (o.incomingSeq != null && existing.sync_seq != null
      ? Number(o.incomingSeq) >= Number(existing.sync_seq) : true);
  // 胜出方的时间戳才写进 updated_at；旧版本重传即使没有字段变化也不许回拨时间。
  const stamp = (newer && clientTs) ? clientTs : (oldTs || serverNow);
  const skipCols = new Set(['id', 'sync_seq', 'source_client', 'deleted_at', 'updated_at', 'owner_uid', ...keys]);
  const patch = {};
  for (const [c, v] of Object.entries(norm)) {
    if (skipCols.has(c)) continue;
    const oldV = existing[c];
    const newV = isBlank(v) ? null : v;
    const oldBlank = isBlank(oldV);
    const newBlank = isBlank(newV);
    if (oldBlank && !newBlank) { patch[c] = newV; continue; }          // 缺口补齐
    if (!oldBlank && newBlank) continue;                                // 不许用空值抹掉旧值
    if (!oldBlank && !newBlank && newer && String(oldV) !== String(newV)) patch[c] = newV;
  }
  // 业务键本身也可能要补（例如历史行没有 battle_id）
  for (const k of keys) {
    if (norm[k] !== undefined && isBlank(existing[k]) && !isBlank(norm[k])) patch[k] = norm[k];
  }
  const changed = Object.keys(patch).length;
  if (!changed && !o.force) {
    return { action: 'skip', id: existing.id, seq: Number(existing.sync_seq) || 0, changed: 0 };
  }
  const seq = o.seq != null ? Number(o.seq) : nextSyncSeq();
  const names = Object.keys(patch);
  run(`UPDATE ${table} SET ${names.map(c => `${c} = ?`).join(', ')},
       sync_seq = ?, updated_at = ?, source_client = ?, deleted_at = NULL WHERE id = ?`,
    [...names.map(c => patch[c]), seq, stamp, src, existing.id]);
  projectOverlayRow(table, { ...norm, ...patch });
  return { action: 'merge', id: existing.id, seq, changed };
}

/** 软删：打 tombstone，pull 才能把删除同步给其它端。 */
function syncSoftDelete(table, keyRow, sourceClient) {
  if (!SAFE_IDENT.test(table) || !SYNC_TABLES.includes(table)) throw new Error('不允许同步的表: ' + table);
  const keys = SYNC_KEYS[table] || ['id'];
  const hit = findByKeys(table, keys, normalizeSyncRow(table, keyRow, tableColumns(table)));
  if (!hit) return { action: 'skip' };
  const seq = nextSyncSeq();
  run(`UPDATE ${table} SET deleted_at = datetime('now','localtime'), sync_seq = ?,
       updated_at = datetime('now','localtime'), source_client = ? WHERE id = ?`,
    seq, String(sourceClient || 'sync').slice(0, 64), hit.id);
  return { action: 'deleted', id: hit.id, seq };
}

/** 各表 max_seq / 行数 / 最后同步时间。前端据此决定首次全量还是增量。 */
function syncStatus() {
  const tables = {};
  for (const t of SYNC_TABLES) {
    try {
      const r = get(`SELECT COUNT(*) AS c, MAX(IFNULL(sync_seq,0)) AS m, MAX(updated_at) AS u FROM ${t}`);
      tables[t] = { rows: Number((r && r.c) || 0), maxSeq: Number((r && r.m) || 0), lastSyncAt: (r && r.u) || null };
    } catch (_) { tables[t] = { rows: 0, maxSeq: 0, lastSyncAt: null }; }
  }
  return { ok: true, serverSeq: currentSyncSeq(), tables };
}

/** 增量拉取。软删行走 deletions，普通行进 changes。
 *  opts.ownerUid：账号隔离——私有表（主公簿）只把「本人抓的 + 无主老行」推给这个账号。 */
function syncPull(since, tables, limit, opts) {
  const s = Math.max(0, Number(since) || 0);
  const cap = Math.max(1, Math.min(1000, Number(limit) || 500));
  const want = (tables && tables.length ? tables : SYNC_TABLES)
    .filter(t => isSyncPullable(t) && SAFE_IDENT.test(t));
  const uid = Number(opts && opts.ownerUid) || 0;
  const changes = {}, deletions = {};
  /* 【2026-12-04】按表公平分片，不再「谁先谁独占」。
   * 旧逻辑是 `perCap = cap - used` + `if (used >= cap) break`：
   * 表顺序里 battle_report_other 排第一，它一取就是整个 cap（客户端传 200），
   * 于是 used 直接打满 → **后面的表一行都取不到**。
   * 表现就是「从云端同步下来始终只有两百来封战报，别的表像不存在」，
   * 而且客户端还要来回十几轮才轮得到下一张表。
   * 现在每张表分 cap/表数，一轮里所有表都往前推一点。 */
  const perCap = Math.max(1, Math.floor(cap / Math.max(1, want.length)));
  let hasMore = false;
  for (const t of want) {
    try {
      const pw = accountScope.privateWhere(t, uid);
      const rows = all(`SELECT * FROM ${t} WHERE IFNULL(sync_seq,0) > ?${pw.sql} ORDER BY sync_seq ASC LIMIT ?`,
        [s, ...pw.params, perCap]);
      const live = [], gone = [];
      for (const r of rows) (r.deleted_at ? gone : live).push(r);
      if (live.length) changes[t] = live;
      if (gone.length) deletions[t] = gone.map(r => r.id);
      if (rows.length >= perCap) hasMore = true;   // 这张表取满了，后面还有
    } catch (_) { /* 表不存在跳过 */ }
  }
  return { ok: true, serverSeq: currentSyncSeq(), since: s, hasMore, changes, deletions };
}

/** 回填历史数据的 sync_seq（只跑一次，按 id 顺序，source_client='migration'）。 */
function backfillSyncSeqForAid(aid) {
  let maxSeq = 0;
  for (const t of SYNC_TABLES) {
    try {
      const cols = allA(aid, `PRAGMA table_info(${t})`).map(r => r.name);
      if (!cols.includes('sync_seq')) continue;
      const hasUpd = cols.includes('updated_at');
      runA(aid, `UPDATE ${t} SET sync_seq = id
        ${hasUpd ? ", updated_at = COALESCE(updated_at, datetime('now','localtime'))" : ''}
        , source_client = COALESCE(source_client, 'migration')
        WHERE IFNULL(sync_seq,0) = 0`);
      const r = getA(aid, `SELECT MAX(IFNULL(sync_seq,0)) AS m FROM ${t}`);
      maxSeq = Math.max(maxSeq, Number((r && r.m) || 0));
    } catch (_) { /* 表不存在 */ }
  }
  // 全局水位推到不低于任何一张表的最大值，否则老数据永远拉不到
  const top = get(`SELECT seq FROM sync_clock WHERE k='main'`);
  const cur = Number((top && top.seq) || 0);
  if (maxSeq > cur) run(`UPDATE sync_clock SET seq = ? WHERE k='main'`, maxSeq);
  return maxSeq;
}

/** tombstone 保留期（默认 90 天），到期物理删除，防止表无限变胖（决策 #36②）。 */
function purgeTombstones(days, aid) {
  const d = Math.max(1, Number(days) || 90);
  let n = 0;
  for (const t of SYNC_TABLES) {
    try {
      const cols = (aid ? allA(aid, `PRAGMA table_info(${t})`) : all(`PRAGMA table_info(${t})`)).map(r => r.name);
      if (!cols.includes('deleted_at')) continue;
      const sql = `DELETE FROM ${t} WHERE deleted_at IS NOT NULL
        AND deleted_at < datetime('now','localtime','-${d} days')`;
      if (aid) runA(aid, sql); else run(sql);
      n++;
    } catch (_) { /* ignore */ }
  }
  return n;
}

/* ------------------- 个人库 → 同盟库 合并迁移（2026-11-28） -------------------
 * 用户口径：个人库与同盟库相互独立、互相同步。
 *   · 无盟/免费期间抓的数据落在个人库（user_data/<uid>.sqlite）；
 *   · 入盟之后，这些数据应当合并进同盟库（去重合并不覆盖），而不是永远
 *     留在个人库里成孤岛 —— 这是「个人库⇄同盟库互相同步」此前唯一断裂的点；
 *   · 反方向「同盟库比个人库新 → 拉取最新」由客户端 pull 通道实现
 *     （网页镜像按 sync_seq 水位增量拉、安卓站点模式直读云端），服务端不复制。
 *
 * 幂等：personal_migration 游标记每张表已迁到的 source id，断点续迁；
 * mergeUpsert 按业务键认领（battle_id / 攻守+秒级时间 / team_key…），
 * 旧空新非空补齐、两边非空取较新一份，重跑只会 skip 不会堆重复行。
 * player_info 例外：私有表按「role_id + owner_uid」认领，绝不能按 role_id
 * 合并到别人抓的同名角色行上（账号隔离铁律）。 */
const MIGRATE_TABLES = [
  'battle_report_other', 'battle_report', 'battle_report_ai', 'battle_city',
  'attack_attendance', 'battle_challenge', 'player_team', 'player_info'
];
function migratePersonalToAlliance(uid, aid, opts) {
  const u = Number(uid) || 0, a = Number(aid) || 0;
  const o = opts || {};
  const perTable = Math.max(1, Math.min(5000, Number(o.perTable) || 2000));
  if (!u || !a) throw new Error('个人库迁移需要 uid 与同盟 ID');
  const out = { ok: true, uid: u, aid: a, tables: {}, scanned: 0, inserted: 0, merged: 0, skipped: 0 };
  const stampNow = new Date().toISOString().replace('T', ' ').slice(0, 19);
  for (const t of MIGRATE_TABLES) {
    let cur = 0;
    try {
      cur = Number((get('SELECT last_id AS v FROM personal_migration WHERE user_id = ? AND table_name = ?',
        [u, t]) || {}).v) || 0;
    } catch (_) { /* 游标表还没建（老进程没重启）就从头迁，mergeUpsert 兜底幂等 */ }

    // ① 从个人库读：ctx 只带 uid，USER_TABLES 路由到 user_data/<uid>.sqlite
    let rows = [];
    try {
      rows = allianceCtx.run({ uid: u }, () => all(
        `SELECT * FROM ${t} WHERE id > ? AND deleted_at IS NULL ORDER BY id ASC LIMIT ?`,
        [cur, perTable]));
    } catch (_) { rows = []; }   // 个人库没这张表 = 没抓过这类数据，跳过
    if (!rows.length) { out.tables[t] = { scanned: 0, lastId: cur, done: true }; continue; }
    const done = rows.length < perTable;
    const agg = { scanned: 0, inserted: 0, merged: 0, skipped: 0 };

    // ② 写进同盟库：ctx 带 aid，同一批业务行按业务键合并（去重不覆盖）
    allianceCtx.run({ aid: a }, () => {
      // 【2026-11-28 全端审计】个人库可能有「手机上别人的战斗」——共用手机/角色不是
      // 自己的，无盟期间抓的战斗按个人归属进了个人库。绑盟迁移若不验归属，这些
      // 别盟战斗会整批灌进新盟库（串库复发）。迁移前按战报内盟名交叉验证：
      // 非空盟名且没有一个匹配目标盟 → 跳过不入库（空盟名=打野/AI，放行）。
      let migScope = null;
      try {
        const allianceScope = require('./alliance_scope');
        migScope = allianceScope.scopeOf(a);
        if (migScope && !migScope.authoritative) migScope = null;   // 盟名未掌握：判不了，不拦
      } catch (_) { migScope = null; }
      const seqPool = [];
      for (let i = 0; i < rows.length; i++) seqPool.push(nextSyncSeq());
      let si = 0;
      const tx = transaction(() => {
        for (const r0 of rows) {
          const r = Object.assign({}, r0, { owner_uid: u });   // 归属 = 抓它的账号
          let res;
          if (t === 'player_info') {
            // 【2026-12-01】主公簿改为同盟内共享：同一角色只留一条，迁移时按 role_id 合并
            // （以前按 role_id+owner_uid 认领，同一个人会被不同账号各插一条，坐标面板里翻倍）。
            const keyCol = r.role_id != null && String(r.role_id) !== '' ? 'role_id' : 'role_name';
            const keyVal = keyCol === 'role_id' ? String(r.role_id) : String(r.role_name || '');
            const exist = keyVal ? get(`SELECT id FROM player_info WHERE IFNULL(${keyCol},'') = ? LIMIT 1`, [keyVal]) : null;
            const cols = tableColumns(t);
            const norm = normalizeSyncRow(t, r, cols);
            norm.owner_uid = u;
            if (exist) {
              // 已有这条：只补齐空字段 + 冲掉旧值，不新增行
              const sets = [], vals = [];
              for (const k of Object.keys(norm)) {
                if (k === 'id' || k === 'sync_seq') continue;
                sets.push(k + ' = ?'); vals.push(norm[k] == null ? null : norm[k]);
              }
              if (sets.length) run(`UPDATE player_info SET ${sets.join(',')} WHERE id = ?`, [...vals, exist.id]);
              res = { action: 'merge' };
            } else {
              const names = Object.keys(norm);
              const seq = seqPool[si];
              run(`INSERT INTO player_info (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
                names.map(k => (norm[k] == null ? null : norm[k])));
              res = { action: 'insert', seq };
            }
          } else if (t === 'battle_report_other' && migScope) {
            const allianceScope = require('./alliance_scope');
            const unions = [];
            for (const k of ['attack_union_name', 'attackUnionName', 'defend_union_name', 'defendUnionName']) {
              const v = String(r0[k] || '').trim();
              if (v) unions.push(allianceScope.norm(v));
            }
            if (unions.length && !unions.some(un => allianceScope.matchesUnion(migScope, un))) {
              res = { action: 'skip' };   // 别盟战斗：不迁入同盟库
            } else {
              res = mergeUpsert(t, r, {
                sourceClient: 'personal-migrate',
                updatedAt: r.updated_at || '',
                seq: seqPool[si]
              });
            }
          } else {
            res = mergeUpsert(t, r, {
              sourceClient: 'personal-migrate',
              updatedAt: r.updated_at || '',
              seq: seqPool[si]
            });
          }
          si++;
          agg.scanned++;
          if (res.action === 'insert') { agg.inserted++; out.inserted++; }
          else if (res.action === 'merge') { agg.merged++; out.merged++; }
          else { agg.skipped++; out.skipped++; }
        }
      });
      tx();
    });
    out.scanned += agg.scanned;
    const maxId = Number(rows[rows.length - 1].id) || cur;
    run(`INSERT INTO personal_migration (user_id, table_name, last_id, merged, skipped, updated_at)
         VALUES (?,?,?,?,?,?)
         ON CONFLICT(user_id, table_name) DO UPDATE SET
           last_id = excluded.last_id, merged = merged + excluded.merged,
           skipped = skipped + excluded.skipped, updated_at = excluded.updated_at`,
      [u, t, maxId, agg.merged, agg.skipped, stampNow]);
    out.tables[t] = Object.assign({ lastId: maxId, done }, agg);
  }
  return out;
}

exports.syncInitTables = syncInitTables;
exports.nextSyncSeq = nextSyncSeq;
exports.currentSyncSeq = currentSyncSeq;
exports.mergeUpsert = mergeUpsert;
exports.syncSoftDelete = syncSoftDelete;
exports.syncStatus = syncStatus;
exports.syncPull = syncPull;
exports.backfillSyncSeqForAid = backfillSyncSeqForAid;
exports.purgeTombstones = purgeTombstones;

/* ====================== 数据纪元（2026-11-28） ======================
 * 服务端库整体重置后，旧客户端没做过本机清理、还揣着旧数据来上传 ——
 * 口径：**没有完成本次纪元清理确认的客户端，一律拒收其上传/同步**。
 * 客户端（网页/安卓/数据端）启动时从 /announcement 或 client/features 拿到
 * dataEpoch，与本机记录比对、完成本机清理后调 POST /sync/epoch-ack 确认；
 * 服务端 WS 与 sync/push 双通道都查确认表，未确认 → 拒收并给原因。
 * 以后每次清库：改 DATA_EPOCH 常量（+1）即可重新触发一轮全局清理与闸门。
 *
 * 🔴 2026-12-03 第五次：**服务端库没有重置**，只是要让客户端把本机缓存里的
 * `side`（敌我标记）丢掉重算。2.1.3 之前的判定是「名单 ID/名字优先」，外盟队伍
 * 被写成 side='ours' 存在本机消息行里，光换 APK 换不掉这些历史行 —— 清一次本机
 * 库最省事。所以 DATA_EPOCH_DAY 保持 2026-11-28 不动（不拒收现有快照），只换纪元号。
 * 客户端下次联网：网页清 localStorage 镜像 + SyncStore；安卓再清 STZB.clearLocal
 * （native 消息缓存）与 __localWipeData（brain sql.js 库）；数据端清 local_store
 * 与 outbox。三者都会自动 epoch-ack，未确认期间 push 返回 426，数据压在本机队列。 */
// 🔴 2026-12-04 第六次：真·重置库。云端主库除 users 外全清、alliance_data/
// user_data 物理删除，客户端本地库换路径（capture.db → capture_v2.db），旧库
// 不再被读。因为是库本身重置（不是「只清客户端缓存」），DATA_EPOCH_DAY 跟着
// 前进到 2026-12-04 是正确的：早于今天的成员快照全部拒收 —— 本次没有需要
// 保留的旧快照。以后若只是清客户端、不重置服务端库，这个日期必须保持不动。
const DATA_EPOCH = 'reset-20261209-1';
/* 🔴 2026-12-09 第七次：服务端库真重置（迁移到新服务器后清库）。主库除账号/配置外全清，
   盟库/用户库物理删除；DATA_EPOCH_DAY 前进到 2026-12-09（清库前的旧快照全部拒收）；
   三端本地库换路径：安卓 capture_v2→capture_v3.db、数据端 capture_local→capture_local_v2.sqlite、
   网页 SyncStore DB_VERSION+1。未 ack 期间 push 返 426、WS 非公共消息拒收。 */
/* 纪元生效日（含当天）。成员快照日期早于这一天的 = 重置前的旧混合数据，
   一律拒收 —— 数据端解码缓冲里压着清库前的旧帧（实测 7 帧多盟混合、最大 732 人
   @2026-11-27），完成纪元确认后会整批重传；纪元闸门只拦「未确认」的客户端，
   确认过的客户端重传旧数据拦不住，这里按快照日期再拦一道。 */
const DATA_EPOCH_DAY = '2026-12-09';
let epochAckReady = false;
function epochAckTable() {
  if (epochAckReady) return;
  run(`CREATE TABLE IF NOT EXISTS data_epoch_ack (
        user_id INTEGER PRIMARY KEY,
        epoch TEXT NOT NULL,
        updated_at TEXT)`);
  epochAckReady = true;
}
/** 该账号是否已完成当前纪元的客户端清理确认。 */
function isEpochAcked(uid) {
  try {
    epochAckTable();
    const r = get('SELECT epoch FROM data_epoch_ack WHERE user_id = ?', [Number(uid) || 0]);
    return !!(r && r.epoch === DATA_EPOCH);
  } catch (_) { return false; }
}
/** 记录纪元确认；epoch 不匹配当前纪元时拒收（防旧客户端拿旧号确认）。 */
function setEpochAck(uid, epoch) {
  epochAckTable();
  const id = Number(uid) || 0;
  if (!id) return { ok: false, error: '未登录' };
  if (String(epoch || '') !== DATA_EPOCH) return { ok: false, want: DATA_EPOCH };
  const cur = get('SELECT user_id FROM data_epoch_ack WHERE user_id = ?', [id]);
  const stamp = new Date().toISOString();
  if (cur) run('UPDATE data_epoch_ack SET epoch = ?, updated_at = ? WHERE user_id = ?', [DATA_EPOCH, stamp, id]);
  else run('INSERT INTO data_epoch_ack (user_id, epoch, updated_at) VALUES (?,?,?)', [id, DATA_EPOCH, stamp]);
  return { ok: true };
}
exports.DATA_EPOCH = DATA_EPOCH;
exports.DATA_EPOCH_DAY = DATA_EPOCH_DAY;
exports.isEpochAcked = isEpochAcked;
exports.setEpochAck = setEpochAck;
exports.migratePersonalToAlliance = migratePersonalToAlliance;

/** 只导出主库（快）：备份时替代 db.persist()，避免把所有同盟库堆在同一个 tick */
exports.persistMain = function persistMain() {
  if (!db) return;
  try {
    const data = db.export();
    writeDbFile(data);
    console.log('[db] 主库落盘:', DB_PATH, data.length, 'bytes');
  } catch (err) {
    console.error('[db] 主库落盘失败:', (err && err.message) || err);
  }
};

/**
 * 分片落盘所有同盟库（不占死事件循环）：
 * 每个库单独 export + 异步写盘，写完 await setImmediate() 把事件循环让出去。
 * sql.js 的 export() 本身仍是同步的，但不再 N 个库连着一口气跑完。
 */
exports.persistAlliancesSliced = async function persistAlliancesSliced() {
  const fsp = fs.promises;
  let n = 0;
  for (const [aid, conn] of allianceConns) {
    await enqueueDiskWrite(async () => {
      try {
        const data = conn.db.export();
        const fp = allianceDbPath(aid);
        const tmp = tmpNameFor(fp);
        await fsp.writeFile(tmp, await dbcodec.encodeAsync(Buffer.from(data)));
        await fsp.rename(tmp, fp);
        n++;
      } catch (err) {
        console.error('[db] 分片落盘同盟库 ' + aid + ' 失败:', (err && err.message) || err);
      }
    });
    await new Promise(r => setImmediate(r));
  }
  return n;
};

/** 把当前 db 导出到 data.sqlite（退出前调用） */
exports.persist = function persist() {
  if (!db) return;
  try {
    const data = db.export();
    writeDbFile(data);
    console.log('[db] 持久化主库到:', DB_PATH, data.length, 'bytes');
  } catch (err) {
    // sql.js 关闭后抛的是字符串 "Database closed"，没有 .message
    console.error('[db] 持久化主库失败:', (err && err.message) || err);
  }
  // 同盟库逐个落盘（主库先落，保证断电时同盟库与主库最终一致）
  for (const [aid, conn] of allianceConns) {
    try {
      const d = conn.db.export();
      writeAllianceFile(aid, d);
    } catch (err) {
      console.error('[db] 持久化同盟库 ' + aid + ' 失败:', (err && err.message) || err);
    }
  }
};

// 给上层 await 的钩子
// 战报坐标反解（wid = x*10000+y），回填脚本与自测共用同一口径
exports.widToXY = widToXY;

exports.ready = ready;
exports.DB_PATH = DB_PATH;
// 【存储迁移】导出统一存储路径，供 backup/admin/governance/public_teams 复用，
// 避免各模块各自 hardcode __dirname 造成「库在新盘、备份在老盘」。
exports.STORAGE_ROOT = STORAGE_ROOT;
exports.DATA_DIR = DATA_DIR;
exports.ALLIANCE_DIR = ALLIANCE_DIR;
exports.USER_DIR = USER_DIR;

// 供扩展模块（features.js）复用的底层查询封装
exports.q = { run, get, all, transaction, lastInsertRowid };
// 战报武将明细解析：考勤的最低等级/兵力口径、玩家战绩页都走同一份解析
exports.parseHeroJson = parseHeroJson;
// 别名：其它模块（march_fp / lineups / sim）读同一列时统一走这个解码器，
// 保证「代号化 BLOB」和「老明文 JSON」两种落盘形态都能正常读。
exports.decodeHeroField = parseHeroJson;
exports.withHeroInfo = withHeroInfo;

// 顶层也暴露常用查询封装（多库路由：run/get/all 按上下文落主库或同盟库，
// runA/getA/allA 显式指定同盟库）。自测与个别模块直接 db.run(...) 调用更顺手。
// 路由所使用的「同盟私有表」权威集合。迁移脚本直接复用，保证拆表与路由完全一致。
exports.ALLIANCE_TABLES = ALLIANCE_TABLES;
// v0.9.x：运行期新建的表（实时指挥 / 上报模板）要同步补进已缓存的同盟库，
// 否则老同盟库在进程内一直用旧 schema，CREATE TABLE IF NOT EXISTS 不会自动生效。
exports.resyncAllianceSchemas = function resyncAllianceSchemas() {
  let n = 0;
  for (const [key, conn] of allianceConns) {
    try {
      copySchemaFromMain(conn.db);
      applyColumnAdditions(conn, COLUMN_ADDITIONS);
      scheduleAlliancePersist(key);
      n++;
    } catch (e) { /* 单个库失败不影响其它库 */ }
  }
  return n;
};

/* 个人库（免费账号）对外入口：同步路由用 touchUserDb 打活跃时间，
   运维/后台用 gcUserDbs 清理、userDataStats 看占用。 */
exports.touchUserDb = touchUserDb;
exports.gcUserDbs = gcUserDbs;
exports.userDataStats = userDataStats;
exports.closeUserConn = closeUserConn;
exports.USER_TABLES = USER_TABLES;
exports.REALTIME_TABLES = REALTIME_TABLES;
/* 库文件命名（测试钩子 + 运维排查用） */
exports.allianceDbPath = allianceDbPath;
exports.userDbPath = userDbPath;
exports.listAllianceFiles = listAllianceFiles;
/* 改盟名/改游戏名后立即失效命名缓存（60s TTL 兜底） */
exports.invalidateNameCaches = () => { allianceFileNameCache.clear(); userNameCache.clear(); };

/* ======================= 闸门审计日志（2026-11-28） =======================
 * 用户红线：掐源头，不是事后清。每一次名单/战报闸门判定（放行+拒绝）都把
 * 「哪台设备、哪个账号、哪个盟、多少人、多少分组、判定结果」落进主库 gate_log，
 * 下次再串库，直接查这张表就能定位到具体设备与账号，不用再靠推断。 */
let _gateLogReady = false;
exports.logGate = function logGate(info) {
  try {
    const i = info || {};
    if (!_gateLogReady) {
      run(`CREATE TABLE IF NOT EXISTS gate_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT, client_id TEXT, user_id INTEGER, aid INTEGER,
        kind TEXT, union_id INTEGER, members INTEGER, groups INTEGER,
        decision TEXT, reason TEXT, detail TEXT)`);
      _gateLogReady = true;
    }
    run('INSERT INTO gate_log (ts, client_id, user_id, aid, kind, union_id, members, groups, decision, reason, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [
      new Date().toISOString(),
      String(i.clientId || '').slice(0, 80),
      Number(i.uid) || 0,
      Number(i.aid) || 0,
      String(i.kind || '').slice(0, 40),
      Number(i.unionId) || 0,
      Number(i.members) || 0,
      Number(i.groups) || 0,
      String(i.decision || '').slice(0, 12),
      String(i.reason || '').slice(0, 48),
      String(i.detail || '').slice(0, 500),
    ]);
  } catch (e) { /* 审计失败绝不影响业务主流程 */ }
};

exports.run = run;
exports.get = get;
exports.all = all;
exports.runA = runA;
exports.getA = getA;
exports.allA = allA;

/* 【2026-12-03】成员快照选片的统一入口（详见 server/roster_snap.js）。
   全站读「最新成员名单」的地方都该走这两个函数，别再写 MAX(snap_date)：
   12-03 出现 534 人的跨服混合快照后，成员页/考勤/看板各自读 MAX，全都被污染。 */
exports.rosterSnapDate = () => latestCleanSnapDate();
exports.rosterSnapDateA = (aid) => {
  try {
    const rows = allA(aid, `SELECT snap_date AS d, COUNT(*) AS n FROM team_user
      WHERE IFNULL(snap_date, '') <> ''
      GROUP BY snap_date ORDER BY snap_date DESC LIMIT 16`) || [];
    // 同上：跨快照投票选可信成员，再挑覆盖可信成员最多的那份快照做展示。
    const t = rosterSnap.pickTrustedSnap(rows, (d) =>
      allA(aid, 'SELECT name, role_id FROM team_user WHERE snap_date = ?', [d]) || []);
    return t.date || rosterSnap.pickSnapDate(rows);
  } catch (e) { return ''; }
};
exports.lastInsertRowid = lastInsertRowid;

// 进程退出时自动持久化（只做一次，避免关闭后再导出）
let exited = false;
function handleExit() {
  if (exited) return;
  exited = true;
  exports.persist();
  try { db && db.close(); } catch (_) { /* ignore */ }
  for (const [, conn] of allianceConns) {
    try { conn.db && conn.db.close(); } catch (_) { /* ignore */ }
  }
}
process.on('beforeExit', handleExit);
process.on('SIGINT', () => { handleExit(); process.exit(0); });
process.on('SIGTERM', () => { handleExit(); process.exit(0); });
process.on('uncaughtException', (err) => {
  console.error('[db] 未捕获异常:', (err && err.message) || err);
  handleExit();
  process.exit(1);
});
