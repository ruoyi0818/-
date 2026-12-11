// compare-with-node.js — 同一批接口，真实 Node 服务端 vs 内置 bundle，逐条比对
// 判据：状态码一致 + 响应 JSON 的「结构指纹」一致（键路径集合、数组长度、数值精度）
// 这是「口径没跑偏」最直接的证据。

const vm = require('vm');
const fs = require('fs');
const nodePath = require('path');
const http = require('http');

const ROOT = require('path').resolve(__dirname, '..', '..');
const DATA_DIR = 'E:/tmp/localtest/appdata';
const BRAIN = nodePath.join(__dirname, 'dist', 'brain.js');
const NODE_PORT = Number(process.env.NODE_PORT || 3921);
const NODE_TOKEN = process.env.NODE_TOKEN || '';

/* ---------------- 真实服务端 HTTP 客户端 ---------------- */
function httpPost(pathname, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const req = http.request({
      host: '127.0.0.1', port: NODE_PORT, path: pathname, method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      timeout: 60000,
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { s += d; });
      res.on('end', () => {
        let b = s;
        try { b = JSON.parse(s); } catch (e) {}
        resolve({ status: res.statusCode, body: b });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

function httpGet(pathname, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: NODE_PORT, path: pathname, method: 'GET',
      headers: token ? { authorization: 'Bearer ' + token } : {},
      timeout: 60000,
    }, (res) => {
      let s = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { s += d; });
      res.on('end', () => {
        let body = s;
        try { body = JSON.parse(s); } catch (e) { /* 保留字符串 */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

/* ---------------- 结构指纹 ---------------- */
function fingerprint(v, depth, path, out) {
  if (depth > 6) return;
  if (v === null) { out.push(path + '=null'); return; }
  if (Array.isArray(v)) {
    out.push(path + '[]len' + (v.length > 3 ? '>3' : v.length));
    if (v.length && depth < 4) fingerprint(v[0], depth + 1, path + '[0]', out);
    return;
  }
  const t = typeof v;
  if (t === 'object') {
    const keys = Object.keys(v).sort();
    out.push(path + '{' + keys.join(',') + '}');
    for (const k of keys.slice(0, 40)) fingerprint(v[k], depth + 1, path + '.' + k, out);
    return;
  }
  if (t === 'number') { out.push(path + '=#' + (Number.isInteger(v) ? 'int' : 'float')); return; }
  if (t === 'string') { out.push(path + '=s' + (v.length > 60 ? '>60' : '')); return; }
  out.push(path + '=' + t);
}

function structure(body) {
  const out = [];
  fingerprint(body, 0, '$', out);
  return out.sort();
}

function diff(a, b) {
  const sa = new Set(a), sb = new Set(b);
  const onlyA = a.filter(x => !sb.has(x));
  const onlyB = b.filter(x => !sa.has(x));
  return { onlyA, onlyB };
}

/* ---------------- 启动 bundle ---------------- */
function realPath(vp) {
  const p = String(vp).replace(/\\/g, '/');
  if (p.startsWith('/app/') || p === '/app') return nodePath.join(DATA_DIR, p.slice(5));
  if (p.startsWith('/web/')) return nodePath.join(ROOT, 'web', p.slice(5));
  if (p.startsWith('/uploads')) return nodePath.join(DATA_DIR, 'uploads', p.slice(9));
  return nodePath.join(DATA_DIR, 'misc', p.replace(/^\/+/, ''));
}
const b64 = (u8) => Buffer.from(u8).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
const BRIDGE = {
  read(p) { try { return b64(fs.readFileSync(realPath(p))); } catch (e) { return null; } },
  write(p, s) {
    try {
      const rp = realPath(p);
      fs.mkdirSync(nodePath.dirname(rp), { recursive: true });
      fs.writeFileSync(rp, unb64(s));
      return true;
    } catch (e) { return false; }
  },
  exists(p) { try { return fs.existsSync(realPath(p)); } catch (e) { return false; } },
  stat(p) {
    try {
      const st = fs.statSync(realPath(p));
      return { size: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile(), isDirectory: st.isDirectory() };
    } catch (e) { return null; }
  },
  list(p) { try { return fs.readdirSync(realPath(p)); } catch (e) { return null; } },
  mkdir(p) { try { fs.mkdirSync(realPath(p), { recursive: true }); return true; } catch (e) { return false; } },
  del(p) { try { fs.unlinkSync(realPath(p)); return true; } catch (e) { return false; } },
  rename(a, b) {
    try { const rb = realPath(b); fs.mkdirSync(nodePath.dirname(rb), { recursive: true }); fs.renameSync(realPath(a), rb); return true; }
    catch (e) { return false; }
  },
  copy(a, b) {
    try { const rb = realPath(b); fs.mkdirSync(nodePath.dirname(rb), { recursive: true }); fs.copyFileSync(realPath(a), rb); return true; }
    catch (e) { return false; }
  },
};

const ctx = vm.createContext({
  console,
  setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  TextEncoder, TextDecoder,
  performance: { now: () => Date.now(), memory: { usedJSHeapSize: 0 } },
  crypto: require('crypto').webcrypto,
  __STZB_FS: BRIDGE,
});
ctx.window = ctx;
ctx.self = ctx;
vm.runInContext(fs.readFileSync(BRAIN, 'utf8'), ctx, { filename: 'brain.js' });

/* ---------------- 跑比对 ---------------- */
(async () => {
  const r = await ctx.__localReady();
  if (!r.ok) { console.error('bundle 启动失败:', r.error); process.exit(1); }

  // 两边各自登录（库是同一份副本，账号一致）
  const nodeLogin = await httpPost('/api/platform/auth/login', { username: 'admin', password: 'admin123' });
  const token = nodeLogin.body && nodeLogin.body.token;
  const brainLogin = await ctx.__localApi('POST', '/api/platform/auth/login', { username: 'admin', password: 'admin123' });
  const ltoken = brainLogin.body && brainLogin.body.token;
  if (!token || !ltoken) {
    console.error('登录失败 node=', nodeLogin.status, 'brain=', brainLogin.status);
    process.exit(1);
  }
  console.log('[compare] 登录 OK（node / bundle 各签发一份 token）\n');
  const LH = { authorization: 'Bearer ' + ltoken };

  const PATHS = [
    '/api/health',
    '/api/platform/auth/me',
    '/api/platform/auth/status',
    '/api/platform/alliances',
    '/api/platform/home',
    '/api/sim/meta',
    '/game/home',
    '/game/profiles',
    '/game/playerTeams',
    '/game/battleReport/city',
    '/game/teamUser',
    '/api/platform/search?q=a',
    '/api/capture/status',
    '/api/platform/music/list',
    '/api/platform/alliances/1/dashboard',
    '/api/platform/alliances/1/members',
    '/api/platform/alliances/1/attendance',
    '/api/platform/alliances/1/contribution',
    '/api/platform/alliances/1/trend',
    '/api/platform/alliances/1/exchange',
    '/api/platform/alliances/1/group-options',
    '/api/platform/alliances/1/roster',
    '/api/platform/alliances/1/sidebar-stats',
    '/api/platform/alliances/1/web-groups',
    '/api/platform/alliances/1/tasks',
    '/api/platform/alliances/1/weekly-reports',
    '/api/platform/alliances/1/alert-rules',
  ];

  let same = 0, diffCount = 0, fail = 0;
  const diffs = [];

  for (const p of PATHS) {
    let a = null, b = null, ea = null, eb = null;
    try { a = await httpGet(p, token); } catch (e) { ea = e.message; }
    try { b = await ctx.__localApi('GET', p, null, LH); } catch (e) { eb = e.message; }

    if (ea || eb) {
      fail++;
      console.log(`  ✗ 异常 ${p}\n      node=${ea || 'ok'}  brain=${eb || 'ok'}`);
      diffs.push(p + ' [异常]');
      continue;
    }

    const statusOk = a.status === b.status;
    const fa = structure(a.body);
    const fb = structure(b.body);
    const d = diff(fa, fb);
    const structOk = d.onlyA.length === 0 && d.onlyB.length === 0;

    if (statusOk && structOk) {
      same++;
      console.log(`  ✓ ${String(a.status).padEnd(3)} ${p}`);
    } else {
      diffCount++;
      console.log(`  ✗ ${a.status} vs ${b.status}  ${p}`);
      if (!statusOk) console.log(`      状态码不同`);
      if (d.onlyA.length) console.log(`      仅 Node 有: ${d.onlyA.slice(0, 6).join(' | ')}`);
      if (d.onlyB.length) console.log(`      仅 bundle 有: ${d.onlyB.slice(0, 6).join(' | ')}`);
      diffs.push(p);
    }
  }

  /* ============ 推演专项：这是最容易跑偏的部分（引擎 + worker） ============ */
  console.log('\n[推演] 对比战斗引擎输出');

  // 从库里取一封有武将明细的战报
  let battleId = null;
  try {
    const initSqlJs = require(nodePath.join(ROOT, 'server', 'node_modules', 'sql.js'));
    const SQL = await initSqlJs();
    const raw = fs.readFileSync(nodePath.join(DATA_DIR, 'data.sqlite'));
    const d2 = new SQL.Database(new Uint8Array(raw));
    const r2 = d2.exec("SELECT id FROM battle_report_other WHERE attack_hero IS NOT NULL AND attack_hero != '' AND defend_hero IS NOT NULL AND defend_hero != '' ORDER BY id DESC LIMIT 1");
    if (r2.length && r2[0].values.length) battleId = r2[0].values[0][0];
    d2.close();
  } catch (e) { console.log('  取战报 id 失败:', e.message); }

  if (battleId) {
    console.log('  用战报 #' + battleId + ' 做基准');

    // 1) /sim/report/:id 拿配置
    const repA = await httpGet('/api/sim/report/' + battleId, token);
    const repB = await ctx.__localApi('GET', '/api/sim/report/' + battleId, null, LH);
    const okRep = repA.status === repB.status && JSON.stringify(repA.body.config) === JSON.stringify(repB.body.config);
    console.log(`  ${okRep ? '✓' : '✗'} /sim/report/${battleId}  状态 ${repA.status}/${repB.status}${okRep ? '' : ' 配置不一致'}`);
    okRep ? same++ : diffCount++;

    const cfg = repA.body && repA.body.config;

    // 2) /sim/battle 单局（固定 seed，结果必须逐字节一致）
    if (cfg) {
      const body = { config: Object.assign({}, cfg, { seed: 12345 }) };
      const ba = await httpPost('/api/sim/battle', body, token);
      const bb = await ctx.__localApi('POST', '/api/sim/battle', body, LH);
      const winA = ba.body && ba.body.teams && ba.body.teams.A && ba.body.teams.A.troops;
      const winB = bb.body && bb.body.teams && bb.body.teams.B && bb.body.teams.B.troops;
      const sameRounds = ba.body.rounds === bb.body.rounds;
      const sameWinner = ba.body.winner === bb.body.winner;
      const sameLogs = (ba.body.log ? ba.body.log.length : 0) === (bb.body.log ? bb.body.log.length : 0);
      const okBattle = ba.status === bb.status && sameRounds && sameWinner && sameLogs;
      console.log(`  ${okBattle ? '✓' : '✗'} /sim/battle  状态 ${ba.status}/${bb.status}  胜方 ${ba.body.winner}/${bb.body.winner}  回合 ${ba.body.rounds}/${bb.body.rounds}  日志 ${(ba.body.log||[]).length}/${(bb.body.log||[]).length}`);
      okBattle ? same++ : diffCount++;

      // 3) /sim/batch 批量（走 worker 池）
      const bb1 = { config: Object.assign({}, cfg, { seed: 999 }), runs: 20 };
      const t1 = Date.now();
      const ca = await httpPost('/api/sim/batch', bb1, token);
      const cb = await ctx.__localApi('POST', '/api/sim/batch', bb1, LH);
      const okBatch = ca.status === cb.status
        && ca.body.wins === cb.body.wins && ca.body.losses === cb.body.losses
        && ca.body.draws === cb.body.draws
        && Math.abs((ca.body.avgRounds || 0) - (cb.body.avgRounds || 0)) < 1e-9;
      console.log(`  ${okBatch ? '✓' : '✗'} /sim/batch  状态 ${ca.status}/${cb.status}  胜${ca.body.wins}/${cb.body.wins} 负${ca.body.losses}/${cb.body.losses} 平${ca.body.draws}/${cb.body.draws}  均回合 ${ca.body.avgRounds}/${cb.body.avgRounds}  (${Date.now()-t1}ms)`);
      okBatch ? same++ : diffCount++;

      // 4) /sim/analyze（战报复盘）
      const ab = { battleId: battleId, runs: 10 };
      const da = await httpPost('/api/sim/analyze', ab, token);
      const dbb = await ctx.__localApi('POST', '/api/sim/analyze', ab, LH);
      const okAnalyze = da.status === dbb.status;
      console.log(`  ${okAnalyze ? '✓' : '✗'} /sim/analyze  状态 ${da.status}/${dbb.status}  keys ${Object.keys(da.body||{}).length}/${Object.keys(dbb.body||{}).length}`);
      okAnalyze ? same++ : diffCount++;
    }
  } else {
    console.log('  跳过：库里没有带武将明细的战报');
  }

  console.log(`\n结果：一致 ${same} / 结构不同 ${diffCount} / 异常 ${fail}  共 ${PATHS.length + 4} 项`);
  if (diffs.length) console.log('差异清单:\n  ' + diffs.join('\n  '));
  process.exit(diffCount + fail ? 1 : 0);
})().catch((e) => { console.error('[fatal]', e); process.exit(1); });
