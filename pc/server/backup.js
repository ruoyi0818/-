// backup.js — 数据库备份：手动快照 / 定时快照 / 保留策略 / 启动自检
//
// 为什么要独立成模块：
//   原来 createBackup/pruneBackups/listBackups 全是 admin.js 里的私有函数，
//   定时任务拿不到；而且 admin.js 会 require features.js，
//   反过来让 features.js 去 require admin.js 就成了循环依赖。
//   这里把备份能力抽成独立模块，两边都能直接用。
//
// 备份产物：server/data/backups/backup-YYYYMMDD-HHMMSS.sqlite
// 文件名必须匹配 backup-\d{8}-\d{6}\.sqlite，否则后台列表接口不认。

const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const jobs = require('./job_slices');
const dbcodec = require('./dbcodec');

// 【2026-12-10 存储迁移】与 db.js 同一口径：CRM_STORAGE_DIR 只改数据位置，
// CRM_DB/CRM_ALLIANCE_DIR 仍是沙箱专用。本模块保持独立（不 require db.js），
// 避免 admin↔features 的循环依赖，所以这里读取同一套环境变量自行派生。
const STORAGE_ROOT = process.env.CRM_STORAGE_DIR ? path.resolve(process.env.CRM_STORAGE_DIR) : null;
const DATA_DIR = STORAGE_ROOT ? path.join(STORAGE_ROOT, 'data') : path.join(__dirname, 'data');
const DB_PATH = process.env.CRM_DB ? path.resolve(process.env.CRM_DB)
  : (STORAGE_ROOT ? path.join(STORAGE_ROOT, 'data.sqlite')
                  : path.join(__dirname, 'data.sqlite'));
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
// 物理分库后每个同盟一个独立文件。原来的 DB_PATH 只指向主库，
// 20 份小时备份里**一行业务数据都没有** —— 60 天后那 2.4GB 战报等于裸奔。
const ALLIANCE_DIR = process.env.CRM_ALLIANCE_DIR
  ? path.resolve(process.env.CRM_ALLIANCE_DIR)
  : (STORAGE_ROOT ? path.join(STORAGE_ROOT, 'alliance_data')
                  : path.join(__dirname, 'alliance_data'));

const FILE_RE = /^backup-\d{8}-\d{6}(-\d+)?\.sqlite$/;
const DAILY_RE = /^daily-\d{8}-\d{6}(-\d+)?\.sqlite$/;
// 小时备份与每日备份分别保留，文件名靠前缀区分
const ANY_RE = /^(backup|daily)-\d{8}-\d{6}(-\d+)?\.sqlite$/;

function stamp(d) {
  const t = d || new Date();
  const p = n => String(n).padStart(2, '0');
  // 时分秒都要补零 —— 少了补零会生成 backup-20261029-046.sqlite 这种
  // 长度不对的文件名，后台的正则校验会把它当非法文件名拒掉
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}

function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

/** 列出现有备份（新的在前） */
function listBackups() {
  ensureBackupDir();
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (e) { return []; }
  const out = [];
  for (const f of names) {
    if (!ANY_RE.test(f)) continue;
    try {
      const st = fs.statSync(path.join(BACKUP_DIR, f));
      out.push({
        file: f,
        bytes: st.size,
        kind: f.startsWith('daily-') ? 'daily' : 'hourly',
        mtimeMs: st.mtimeMs,
        mtime: new Date(st.mtime).toISOString().replace('T', ' ').slice(0, 19)
      });
    } catch (e) { /* 文件刚好被删掉，跳过 */ }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 创建一份备份快照。
 * @param {object} db         db.js 模块（需要 persist()）
 * @param {string} reason     备份原因（写进日志，不进文件名）
 * @param {number} keep       小时备份保留份数
 * @param {number} keepDaily  每日备份保留份数
 * @param {string} kind       'hourly'（默认）或 'daily'
 */
function createBackup(db, reason, keep, keepDaily, kind) {
  if (!fs.existsSync(DB_PATH)) {
    const e = new Error('数据库文件尚未生成');
    e.status = 400;
    throw e;
  }
  // sql.js 落盘有 200ms debounce 延迟，备份前强制写一次，否则备到的是旧数据。
  // 只落主库（快）：同盟库体积大，交给 backupAlliances() 的分片异步流程，
  // 避免一次 db.persist() 把 N 个库的 export 全堆在同一个 tick 堵死事件循环。
  if (db && typeof db.persistMain === 'function') db.persistMain();
  else if (db && typeof db.persist === 'function') db.persist();
  ensureBackupDir();

  const prefix = kind === 'daily' ? 'daily-' : 'backup-';
  // 同一秒内重复备份会撞文件名，加序号区分
  let file = `${prefix}${stamp()}.sqlite`;
  let dest = path.join(BACKUP_DIR, file);
  let n = 1;
  while (fs.existsSync(dest)) {
    file = `${prefix}${stamp()}-${n}.sqlite`;
    dest = path.join(BACKUP_DIR, file);
    n++;
  }
  fs.copyFileSync(DB_PATH, dest);
  const bytes = fs.statSync(dest).size;
  if (keep) pruneBackups(keep, keepDaily);
  return { file, reason: reason || '', bytes, kind: kind === 'daily' ? 'daily' : 'hourly', path: dest };
}

/**
 * 只保留最新的 keep 份，其余删掉。
 *
 * 注意两个坑：
 * 1) 排序用**文件名里的时间戳**而不是 mtime —— 文件被复制/恢复后 mtime 会变，
 *    按 mtime 排会删错文件。文件名的时间戳是权威的。
 * 2) 小时备份和每日备份混在同一个目录，共用一个 keep 池会互相挤掉：
 *    一天下来 24 份小时备份就把 7 份每日备份全顶掉了。
 *    所以每日备份单独走 keepDaily，且命名加 daily- 前缀区分。
 */
function pruneBackups(keep, keepDaily) {
  const nHour = Math.max(1, Number(keep) || 20);
  const nDay = Math.max(0, Number(keepDaily) || 0);

  const all = listBackups();
  const hourly = all.filter(b => !b.file.startsWith('daily-'));
  const daily = all.filter(b => b.file.startsWith('daily-'));

  let removed = 0;
  // 文件名 backup-YYYYMMDD-HHMMSS 的字典序 == 时间序，倒序即「最新在前」
  const byNameDesc = (a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0);

  for (const b of hourly.slice(nHour)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, b.file)); removed++; } catch (e) { /* ignore */ }
  }
  for (const b of daily.sort(byNameDesc).slice(nDay)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, b.file)); removed++; } catch (e) { /* ignore */ }
  }
  return removed;
}

/**
 * 校验一个备份文件是不是真的能用的 SQLite 库。
 * 只读文件头 + 试着读一次 schema，避免把坏备份当成好备份留着。
 */
function verifyBackup(file) {
  const p = path.join(BACKUP_DIR, file);
  if (!fs.existsSync(p)) return { ok: false, error: '备份文件不存在' };
  try {
    const st = fs.statSync(p);
    /* 【2026-12-01】库文件改成 STZDB1+gzip 私有格式后，文件头不再是 "SQLite format 3"。
     * 这里先嗅头：是私有包或旧 .gz 备份就用 dbcodec 还原再看真身，明文备份照旧只读头。 */
    let head = Buffer.alloc(16);
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
    let probe = head;
    const isGzip = head[0] === 0x1f && head[1] === 0x8b;
    if (dbcodec.isPacked(head) || isGzip) {
      try { probe = dbcodec.decodeDeep(fs.readFileSync(p)); } catch (e) {
        return { ok: false, error: '压缩包无法解压：' + ((e && e.message) || e) };
      }
    }
    const magic = probe.toString('utf8', 0, 15);
    if (magic !== 'SQLite format 3') return { ok: false, error: '不是有效的 SQLite 文件' };
    return { ok: true, bytes: st.size, mtime: new Date(st.mtime).toISOString().replace('T', ' ').slice(0, 19) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * 启动自检：看最近一份备份是否可用。
 * 备份全坏或一个都没有都会告警，但**不阻止服务启动**——服务挂了备份也没意义。
 */
function startupSelfCheck() {
  const list = listBackups();
  if (!list.length) {
    return { ok: false, level: 'warn', message: '还没有任何备份，首次启动将立即生成一份' };
  }
  const latest = list[0];
  const v = verifyBackup(latest.file);
  if (!v.ok) {
    return { ok: false, level: 'error', message: `最近备份 ${latest.file} 校验失败：${v.error}`, file: latest.file };
  }
  return { ok: true, level: 'info', message: `最近备份 ${latest.file}（${v.bytes} 字节，${v.mtime}）校验通过`, file: latest.file, bytes: v.bytes };
}

/* ==================== 同盟库备份（分库后补上的缺口） ====================
 * 策略与「直接 copy 2.4GB × 20 份」相反：
 *   - 小时档：每个同盟只留**一份** alliance-<aid>-latest.sqlite.gz，覆盖式写；
 *   - 每日档：daily-alliance-<aid>-<时间戳>.sqlite.gz，每个盟保留 7 份；
 *   - 全部走流式 gzip（武将 JSON 明文实测能压到 36%，代号化后更小），
 *     不做整文件读进内存，也不复制 20 份全量。
 * 写之前先 db.persist() 把所有同盟库强制落盘，保证快照是一致的现场。
 */
const ALLIANCE_FILE_RE = /^(\d+)\.sqlite$/;

function allianceFiles() {
  if (!fs.existsSync(ALLIANCE_DIR)) return [];
  // 【2026-11-28】命名库（区号-同盟名.sqlite）：aid 从 _names.json 登记反查；遗留数字名照旧
  const out = [];
  let reg = {};
  try { reg = JSON.parse(fs.readFileSync(path.join(ALLIANCE_DIR, '_names.json'), 'utf8')) || {}; } catch (_) {}
  const byFile = new Map();
  for (const [aid, file] of Object.entries(reg)) { if (/^\d+$/.test(aid)) byFile.set(String(file), aid); }
  let names = [];
  try { names = fs.readdirSync(ALLIANCE_DIR); } catch (_) { return []; }
  for (const f of names) {
    if (!/\.sqlite$/.test(f) || f.startsWith('_')) continue;
    const m = ALLIANCE_FILE_RE.exec(f);
    const aid = m ? m[1] : (byFile.get(f) || null);
    if (aid) out.push({ aid, src: path.join(ALLIANCE_DIR, f) });
  }
  return out;
}

function listAllianceBackups() {
  ensureBackupDir();
  let names = [];
  try { names = fs.readdirSync(BACKUP_DIR); } catch (_) { return []; }
  return names.filter(n => /^(daily-)?alliance-\d+-(latest|\d{8}-\d{6})\.sqlite\.gz$/.test(n))
    .map(n => {
      const st = fs.statSync(path.join(BACKUP_DIR, n));
      return { file: n, bytes: st.size, mtimeMs: st.mtimeMs,
        kind: n.startsWith('daily-') ? 'daily' : 'hourly' };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

async function gzipFile(src, dest) {
  /* 【2026-12-01】库文件本身已经是 STZDB1+gzip 包，再压一遍只会更慢、体积还可能变大。
   * 嗅到魔数就直接复制（备份仍沿用 .sqlite.gz 命名，内部装的就是那个包）。 */
  try {
    const fd = fs.openSync(src, 'r');
    const head = Buffer.alloc(8);
    try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    if (dbcodec.isPacked(head)) {
      const tmpc = dest + '.tmp';
      await fs.promises.copyFile(src, tmpc);
      await fs.promises.rename(tmpc, dest);
      return (await fs.promises.stat(dest)).size;
    }
  } catch (_) { /* 嗅探失败就走下面的 gzip 路径 */ }
  const tmp = dest + '.tmp';
  await pipeline(fs.createReadStream(src), zlib.createGzip({ level: 4 }), fs.createWriteStream(tmp));
  await fs.promises.rename(tmp, dest);
  return (await fs.promises.stat(dest)).size;
}

/**
 * 备份所有同盟库。返回 Promise，调度器不 await（大库压缩可能要几秒）。
 * @param {object} db  db.js 模块（需要 persist()）
 * @param {object} opts { daily:boolean, keepDaily:number }
 */
async function backupAlliances(db, opts) {
  const o = opts || {};
  if (!fs.existsSync(ALLIANCE_DIR)) return { ok: true, files: [], skipped: '没有同盟库目录' };
  // 分片落盘：每个同盟库 export 完都让出事件循环，不再一次性同步全落
  if (db && typeof db.persistAlliancesSliced === 'function') await db.persistAlliancesSliced();
  else if (db && typeof db.persist === 'function') db.persist();
  ensureBackupDir();
  const out = [];
  for (const f of allianceFiles()) {
    try {
      const hourly = `alliance-${f.aid}-latest.sqlite.gz`;
      const bytes = await gzipFile(f.src, path.join(BACKUP_DIR, hourly));
      out.push({ aid: f.aid, file: hourly, bytes, kind: 'hourly' });
      if (o.daily) {
        const daily = `daily-alliance-${f.aid}-${stamp()}.sqlite.gz`;
        const dbytes = await gzipFile(f.src, path.join(BACKUP_DIR, daily));
        out.push({ aid: f.aid, file: daily, bytes: dbytes, kind: 'daily' });
      }
    } catch (err) {
      out.push({ aid: f.aid, ok: false, error: (err && err.message) || String(err) });
    }
    await jobs.yieldLoop();   // 每个盟之间让出，HTTP/WS 不会被连续 gzip 饿死
  }
  // 每日档按 aid 各留 keepDaily 份，小时档天然只有一份，不需要 prune
  const keep = Math.max(0, Number(o.keepDaily) || 7);
  if (keep) {
    const byAid = {};
    for (const b of listAllianceBackups().filter(x => x.kind === 'daily')) {
      const m = /^daily-alliance-(\d+)-/.exec(b.file);
      if (!m) continue;
      (byAid[m[1]] = byAid[m[1]] || []).push(b.file);
    }
    for (const files of Object.values(byAid)) {
      // 文件名带时间戳，字典序即时间序
      for (const f of files.sort().reverse().slice(keep)) {
        try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (_) { /* ignore */ }
      }
    }
  }
  console.log(`[backup] 同盟库备份 ${out.filter(x => x.ok !== false).length} 份（含每日档 ${o.daily ? '是' : '否'}）`);
  return { ok: true, files: out };
}

/**
 * 定时备份调度器。
 * - 每小时一份（覆盖当天任意时刻的现场）
 * - 每天一份（固定凌晨 03:10 的整点快照，跨天好找）
 * - 保留：小时备份 24 份 + 每日备份 7 份
 * 不引第三方 cron 依赖，用 setInterval 自己算下一次触发点。
 */
function startScheduler(db, opts) {
  const o = opts || {};
  const HOURLY_MS = 60 * 60 * 1000;
  // 每次小时备份都要把整个 sql.js 主库序列化落盘（7.5MB 级别，实测 2~3 秒），
  // 这段时间事件循环完全被占住 —— 用户体感就是「点了没反应」。
  // 备份密度从 1 小时降到 2 小时（可用 CRM_BACKUP_INTERVAL_H 调整），
  // 并记录上次备份时间，重启后不会额外补一份。
  const HOURLY_INTERVAL_MS = Math.max(1, Math.min(24, Number(process.env.CRM_BACKUP_INTERVAL_H) || 2)) * 3600 * 1000;
  const HOUR_KEEP = Number(o.hourKeep) || 24;
  const DAY_KEEP = Number(o.dayKeep) || 7;
  const onEvent = typeof o.onEvent === 'function' ? o.onEvent : () => {};

  let timer = null;
  let lastHourly = null;   // 最近一次小时备份的小时键
  let lastHourlyAt = 0;    // 最近一次小时备份的时间戳（控制间隔）
  let lastDaily = null;    // 最近一次每日备份的日期键

  function hourKey(d) {
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${d.getHours()}`;
  }
  function dayKey(d) {
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate())}`;
  }

  function doHourly(reason) {
    jobs.mark('job:backup-hourly');
    try {
      const r = createBackup(db, reason || '定时备份', HOUR_KEEP, DAY_KEEP, 'hourly');
      lastHourly = hourKey(new Date());
      lastHourlyAt = Date.now();
      onEvent({ type: 'hourly', ok: true, ...r });
      console.log(`[backup] ${reason || '定时备份'}：${r.file}（${r.bytes} 字节）`);
      // 分库后主库之外还有 N 个同盟库，别漏掉 —— 带锁的异步分片任务，
      // 不阻塞定时线程，也不会和手动触发 / 每日档互相重入。
      jobs.runExclusive('alliance-backup',
        () => backupAlliances(db, { daily: false, keepDaily: DAY_KEEP }),
        msg => console.warn(msg));
      return r;
    } catch (err) {
      onEvent({ type: 'hourly', ok: false, error: err.message });
      console.warn('[backup] 定时备份失败:', err.message);
      return null;
    }
  }

  function doDaily(reason) {
    jobs.mark('job:backup-daily');
    try {
      const r = createBackup(db, reason || '每日备份', HOUR_KEEP, DAY_KEEP, 'daily');
      lastDaily = dayKey(new Date());
      onEvent({ type: 'daily', ok: true, ...r });
      console.log(`[backup] ${reason || '每日备份'}：${r.file}（${r.bytes} 字节）`);
      jobs.runExclusive('alliance-backup',
        () => backupAlliances(db, { daily: true, keepDaily: DAY_KEEP }),
        msg => console.warn(msg));
      return r;
    } catch (err) {
      onEvent({ type: 'daily', ok: false, error: err.message });
      console.warn('[backup] 每日备份失败:', err.message);
      return null;
    }
  }

  function tick() {
    jobs.mark('job:backup-tick');
    const now = new Date();
    const hk = hourKey(now);
    if (hk !== lastHourly && (!lastHourlyAt || now.getTime() - lastHourlyAt >= HOURLY_INTERVAL_MS)) {
      // 跨过整点且超过设定间隔才补一份，接上上一次的时间线
      doHourly('定时备份（间隔 ' + Math.round(HOURLY_INTERVAL_MS / 3600000) + ' 小时）');
    }
    // 每日备份放在 03:10，避开整点高峰
    if (now.getHours() === 3 && now.getMinutes() >= 10 && now.getMinutes() < 40) {
      const dk = dayKey(now);
      if (dk !== lastDaily) doDaily('每日定时备份');
    }
  }

  // 每 5 分钟检查一次「是否跨过了某个整点」
  timer = setInterval(tick, 5 * 60 * 1000);
  if (timer.unref) timer.unref();   // 不阻止进程退出

  // 启动时记下当前时间点，避免启动瞬间就重复备份
  lastHourly = hourKey(new Date());
  lastDaily = dayKey(new Date());

  return {
    stop() { if (timer) { clearInterval(timer); timer = null; } },
    status() {
      return {
        running: !!timer,
        hourKeep: HOUR_KEEP,
        dayKeep: DAY_KEEP,
        lastHourly,
        lastDaily,
        count: listBackups().length
      };
    },
    tick,
    doHourly,
    doDaily
  };
}

module.exports = {
  DB_PATH,
  BACKUP_DIR,
  ALLIANCE_DIR,
  ensureBackupDir,
  listBackups,
  listAllianceBackups,
  backupAlliances,
  createBackup,
  pruneBackups,
  verifyBackup,
  startupSelfCheck,
  startScheduler
};
