/* migrate_battle_extra.js — 把历史明文 battle_extra 改写成字典代号格式
 * ===================================================================
 * 新写入的战报入库时已经自动代号化（见 battle_extra_codec.js），
 * 存量行仍是明文 JSON（读取端兼容，不影响功能），只是白占体积。
 * 这个脚本把存量行一次性转掉：
 *   battle_extra: {"resType":11,"cityType":4,...}  →  H[10511164,100020,...]
 * 实测 24760 行可把该列从 6.33MB 压到约 1.6MB。
 *
 * ⚠️ 服务运行时只处理「最近 N 分钟没被改动」的库（进程里已打开的库会被它自己的
 *    内存副本覆盖，白干一次不算事故，但没必要）。最稳的是停后端再跑。
 *
 * 用法：
 *   node server/migrate_battle_extra.js                 # 全部库，跳过 10 分钟内动过的
 *   node server/migrate_battle_extra.js --min-age 0     # 不设保护（后端已停时用）
 *   node server/migrate_battle_extra.js --db server/alliance_data/X0108-xxx.sqlite
 *   node server/migrate_battle_extra.js --dry
 */
const path = require('path');
const fs = require('fs');
const dbcodec = require('./dbcodec');
const bec = require('./battle_extra_codec');

const HOME = __dirname;
const argv = process.argv.slice(2);
const has = (k) => argv.includes(k);
const val = (k, d) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const DRY = has('--dry');
const MIN_AGE_MS = Math.max(0, Number(val('--min-age', 10))) * 60 * 1000;
const ONLY = val('--db', '');

function listDbs() {
  if (ONLY) return [path.resolve(ONLY)];
  const out = [];
  const main = process.env.CRM_DB ? path.resolve(process.env.CRM_DB) : path.join(HOME, 'data.sqlite');
  if (fs.existsSync(main)) out.push(main);
  for (const dir of ['alliance_data', 'user_data']) {
    const d = path.join(HOME, dir);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (f.endsWith('.sqlite') && !f.startsWith('_')) out.push(path.join(d, f));
    }
  }
  return out;
}

(async () => {
  const initSqlJs = require('sql.js');
  let SQL = null;
  let totalConverted = 0, totalRows = 0, savedBytes = 0;

  for (const p of listDbs()) {
    if (!fs.existsSync(p)) { console.log('[skip] 不存在 ' + p); continue; }
    const st = fs.statSync(p);
    if (Date.now() - st.mtimeMs < MIN_AGE_MS) {
      console.log('[skip] 最近仍在写入 ' + path.basename(p));
      continue;
    }
    try {
      if (!SQL) SQL = await initSqlJs();
      const plain = dbcodec.readDbFileSync(p);
      const inst = new SQL.Database(new Uint8Array(plain));
      // substr 判前缀：LIKE 'H[%' 里的 [ 是字符类起始符，不能用
      const res = inst.exec("SELECT COUNT(*) FROM battle_report_other WHERE battle_extra IS NOT NULL AND battle_extra <> '' AND substr(battle_extra,1,2) <> 'H['");
      const pending = res[0] ? Number(res[0].values[0][0]) : 0;
      if (!pending) {
        try { inst.close(); } catch (_) {}
        continue;
      }
      if (DRY) {
        console.log('[dry] ' + path.basename(p) + ' 待转换 ' + pending + ' 行（' + (st.size / 1048576).toFixed(1) + 'MB）');
        try { inst.close(); } catch (_) {}
        continue;
      }
      const rows = inst.exec("SELECT id, battle_extra FROM battle_report_other WHERE battle_extra IS NOT NULL AND battle_extra <> '' AND substr(battle_extra,1,2) <> 'H['");
      const list = rows[0] ? rows[0].values : [];
      const t0 = Date.now();
      let ms = 0;
      inst.run('BEGIN');
      const stmt = inst.prepare('UPDATE battle_report_other SET battle_extra = ? WHERE id = ?');
      for (const [id, raw] of list) {
        let obj = null;
        try { obj = JSON.parse(raw); } catch (_) { obj = null; }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
        const coded = bec.encode(obj);
        if (!coded || bec.isCoded(raw)) continue;
        stmt.run([coded, id]);
        ms++;
      }
      stmt.free();
      inst.run('COMMIT');
      const packed = dbcodec.encode(Buffer.from(inst.export()));
      const tmp = p + '.migtmp';
      fs.writeFileSync(tmp, packed);
      fs.renameSync(tmp, p);
      try { inst.close(); } catch (_) {}
      totalConverted += ms; totalRows += list.length;
      savedBytes += st.size - packed.length;
      console.log('[ok] ' + path.basename(p) + ' 转换 ' + ms + '/' + list.length + ' 行，'
        + (st.size / 1048576).toFixed(1) + 'MB → ' + (packed.length / 1048576).toFixed(1) + 'MB（' + (Date.now() - t0) + 'ms）');
    } catch (e) {
      console.error('[fail] ' + path.basename(p) + ': ' + ((e && e.message) || e));
    }
    await new Promise(r => setImmediate(r));
  }
  console.log('----');
  console.log('共转换 ' + totalConverted + ' 行（扫描 ' + totalRows + '），文件体积合计减少 '
    + (savedBytes / 1048576).toFixed(1) + 'MB');
})();
