/* pack_dbs.js — 把仍是明文的库文件整理（VACUUM）并压成 STZDB1 容器
 * ===================================================================
 * 服务运行时也能跑：默认只处理「个人库」且只动最近 N 分钟没被改过的文件，
 * 避免和进程里已打开的库互相覆盖。
 *
 * 用法：
 *   node server/pack_dbs.js                 # 只处理个人库，跳过 10 分钟内动过的
 *   node server/pack_dbs.js --min-age 30    # 放宽到 30 分钟
 *   node server/pack_dbs.js --all           # 连主库/同盟库一起处理（必须先停后端！）
 *   node server/pack_dbs.js --dry           # 只看会处理哪些、能省多少
 */
const path = require('path');
const fs = require('fs');
const dbcodec = require('./dbcodec');

const HOME = __dirname;
const DB_PATH = process.env.CRM_DB ? path.resolve(process.env.CRM_DB) : path.join(HOME, 'data.sqlite');
const ALLIANCE_DIR = process.env.CRM_ALLIANCE_DIR ? path.resolve(process.env.CRM_ALLIANCE_DIR) : path.join(HOME, 'alliance_data');
const USER_DIR = path.join(HOME, 'user_data');

const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const val = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const DRY = has('--dry');
const SCOPE_ALL = has('--all');
// 已经是 STZDB1 但算法不是当前最优（标记 1 = 旧 gzip）时，也重压一遍
const REENCODE = has('--reencode');
const CUR_ALGO = dbcodec.ALGO_BROTLI;
const MIN_AGE_MS = Math.max(0, Number(val('--min-age', 10))) * 60 * 1000;

function listFiles() {
  const out = [];
  if (SCOPE_ALL && fs.existsSync(DB_PATH)) out.push({ p: DB_PATH, kind: 'main' });
  if (SCOPE_ALL && fs.existsSync(ALLIANCE_DIR)) {
    for (const f of fs.readdirSync(ALLIANCE_DIR)) {
      if (f.endsWith('.sqlite') && !f.startsWith('_')) out.push({ p: path.join(ALLIANCE_DIR, f), kind: 'alliance' });
    }
  }
  if (fs.existsSync(USER_DIR)) {
    for (const f of fs.readdirSync(USER_DIR)) {
      if (f.endsWith('.sqlite') && !f.startsWith('_')) out.push({ p: path.join(USER_DIR, f), kind: 'user' });
    }
  }
  return out;
}

(async () => {
  const initSqlJs = require('sql.js');
  let SQL = null;
  const files = listFiles();
  let done = 0, skipped = 0, before = 0, after = 0;
  for (const f of files) {
    const st = fs.statSync(f.p);
    before += st.size;
    let head = Buffer.alloc(8);
    const fd = fs.openSync(f.p, 'r');
    try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    const isPacked = head.toString('ascii', 0, 6) === 'STZDB1';
    if (isPacked && !(REENCODE && head[6] !== CUR_ALGO)) { skipped++; continue; }
    if (Date.now() - st.mtimeMs < MIN_AGE_MS) {
      skipped++;
      console.log('[skip] 最近仍在写入 ' + path.basename(f.p));
      continue;
    }
    if (DRY) {
      console.log('[dry] 会处理 ' + path.basename(f.p) + '  ' + (st.size / 1048576).toFixed(1) + ' MB');
      after += st.size;
      continue;
    }
    try {
      if (!SQL) SQL = await initSqlJs();
      const plain = dbcodec.decode(fs.readFileSync(f.p));
      const inst = new SQL.Database(new Uint8Array(plain));
      let vms = 0;
      const t0 = Date.now();
      try { inst.run('VACUUM'); vms = Date.now() - t0; } catch (e) { /* 老库可能有怪表 */ }
      const packed = dbcodec.encode(Buffer.from(inst.export()));
      try { inst.close(); } catch (_) {}
      const tmp = f.p + '.packtmp';
      fs.writeFileSync(tmp, packed);
      fs.renameSync(tmp, f.p);
      done++;
      after += packed.length;
      console.log('[ok] ' + path.basename(f.p) + '  ' + (st.size / 1048576).toFixed(1) + 'MB → '
        + (packed.length / 1048576).toFixed(1) + 'MB（VACUUM ' + vms + 'ms）');
    } catch (e) {
      skipped++;
      after += st.size;
      console.error('[fail] ' + path.basename(f.p) + ': ' + ((e && e.message) || e));
    }
    await new Promise(r => setImmediate(r));
  }
  console.log('----');
  console.log('处理 ' + done + ' 个，跳过 ' + skipped + ' 个；'
    + (before / 1048576).toFixed(1) + 'MB → ' + (after / 1048576).toFixed(1) + 'MB');
})();
