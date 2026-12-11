// test-local.js — 在 Node 里模拟 WebView 环境，跑 brain.js
// 目的：证明「服务端逻辑能脱离 Node 运行」，并且接口输出与 PC 端一致。

const vm = require('vm');
const fs = require('fs');
const nodePath = require('path');

const ROOT = require('path').resolve(__dirname, '..', '..');
const DATA_DIR = 'E:/tmp/localtest/appdata';
const BRAIN = nodePath.join(__dirname, 'dist', 'brain.js');

// 准备一份可写的私有目录
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(nodePath.join(DATA_DIR, 'logs'), { recursive: true });

/* ---------- 虚拟路径 -> 真实路径 ---------- */
function realPath(vp) {
  const p = String(vp).replace(/\\/g, '/');
  if (p.startsWith('/app/') || p === '/app') {
    return nodePath.join(DATA_DIR, p.slice(5));
  }
  if (p.startsWith('/web/')) {
    return nodePath.join(ROOT, 'web', p.slice(5));
  }
  if (p.startsWith('/uploads')) {
    return nodePath.join(DATA_DIR, 'uploads', p.slice(9));
  }
  return nodePath.join(DATA_DIR, 'misc', p.replace(/^\/+/, ''));
}

const b64 = (u8) => Buffer.from(u8).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

const FS_BRIDGE = {
  read(p) {
    try { return b64(fs.readFileSync(realPath(p))); } catch (e) { return null; }
  },
  write(p, s) {
    try {
      const rp = realPath(p);
      fs.mkdirSync(nodePath.dirname(rp), { recursive: true });
      fs.writeFileSync(rp, unb64(s));
      return true;
    } catch (e) { console.error('[fs.write]', p, e.message); return false; }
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
    try {
      const rb = realPath(b);
      fs.mkdirSync(nodePath.dirname(rb), { recursive: true });
      fs.renameSync(realPath(a), rb);
      return true;
    } catch (e) { return false; }
  },
  copy(a, b) {
    try {
      const rb = realPath(b);
      fs.mkdirSync(nodePath.dirname(rb), { recursive: true });
      fs.copyFileSync(realPath(a), rb);
      return true;
    } catch (e) { return false; }
  },
};

/* ---------- 沙箱 ---------- */
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  queueMicrotask,
  TextEncoder, TextDecoder,
  performance: { now: () => Date.now(), memory: { usedJSHeapSize: 0, totalJSHeapSize: 0 } },
  crypto: require('crypto').webcrypto,
  __STZB_FS: FS_BRIDGE,
};
const ctx = vm.createContext(sandbox);
ctx.window = ctx;
ctx.self = ctx;

const code = fs.readFileSync(BRAIN, 'utf8');
console.log('[test] 加载 brain.js', (code.length / 1048576).toFixed(2), 'MB');

const t0 = Date.now();
vm.runInContext(code, ctx, { filename: 'brain.js' });
console.log('[test] 执行完成', Date.now() - t0, 'ms');

(async () => {
  const ready = await ctx.__localReady();
  console.log('[test] 就绪:', JSON.stringify(ready), '累计', Date.now() - t0, 'ms');
  if (!ready.ok) process.exit(1);

  /* ---------- 建一个本地管理员 + token ---------- */
  const auth = await ctx.__localApi('POST', '/api/platform/auth/login', { username: 'admin', password: 'admin123' });
  console.log('[test] 登录:', auth.status, JSON.stringify(auth.body).slice(0, 160));
  const token = (auth.body && (auth.body.token || (auth.body.data && auth.body.data.token))) || null;
  if (!token) {
    console.log('登录失败，无法继续');
    process.exit(1);
  }

  const H = { authorization: 'Bearer ' + token };
  const CASES = [
    ['GET', '/api/health', null, null],
    ['GET', '/api/platform/auth/me', null, H],
    ['GET', '/api/platform/alliances', null, H],
    ['GET', '/api/platform/auth/status', null, null],
    ['GET', '/api/sim/meta', null, H],
    ['GET', '/game/battleReport/other/new?page=1&size=5', null, H],
    ['GET', '/api/platform/search?q=test', null, H],
    ['GET', '/api/capture/status', null, H],
  ];

  let pass = 0, fail = 0;
  for (const [m, url, body, headers] of CASES) {
    const t = Date.now();
    try {
      const r = await ctx.__localApi(m, url, body, headers);
      const ms = Date.now() - t;
      const isObj = r.body && typeof r.body === 'object';
      const desc = isObj ? Object.keys(r.body).slice(0, 5).join(',') : String(r.body).slice(0, 40);
      const ok = r.status >= 200 && r.status < 400;
      if (ok) pass++; else fail++;
      console.log(`  ${ok ? '✓' : '✗'} ${String(r.status).padEnd(3)} ${ms}ms  ${url.slice(0, 52).padEnd(52)} ${desc}`);
    } catch (e) {
      fail++;
      console.log(`  ✗ ERR  ${url}  ${e.message}`);
    }
  }

  console.log(`\n[test] 通过 ${pass} / 失败 ${fail}`);
  // 确认落盘
  const dbFile = nodePath.join(DATA_DIR, 'data.sqlite');
  if (fs.existsSync(dbFile)) {
    console.log('[test] 数据库已落盘:', (fs.statSync(dbFile).size / 1048576).toFixed(2), 'MB');
  } else {
    console.log('[test] 警告：数据库未落盘');
  }
  await new Promise(r => setTimeout(r, 500));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('[test] 异常', e);
  process.exit(1);
});
