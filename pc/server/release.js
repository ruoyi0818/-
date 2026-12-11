/* release.js — 双版本流水线（底层客户端版本 / 业务资源版本）
 * ==================================================================
 * deploy/release.json 由 deploy/pipeline.py 自动生成/更新：
 *   clientVersion    APK/EXE 的底层版本（仅 SDK / JsBridge / 主进程改动时升）
 *   buildHash        打包时的 git commit 短哈希
 *   resourceVersion  业务资源版本（各端 manifest 自己按文件哈希算，不在这里维护）
 *   updateMode       optional | force（权限/协议重大变更时设 force）
 *   minClientVersion 允许访问接口的最低底层客户端版本
 *
 * 各端 manifest 接口把 extra(platform) 合并进返回值；
 * enforce 中间件对带 X-Client-Version 的旧客户端返回 426，实现服务端拦截。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.resolve(__dirname, '..', 'deploy', 'release.json');
let cache = null;
let cacheMtime = 0;

function meta() {
  try {
    const st = fs.statSync(FILE);
    if (!cache || st.mtimeMs !== cacheMtime) {
      cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cacheMtime = st.mtimeMs;
    }
  } catch (e) { cache = cache || {}; }
  return cache || {};
}

function cmp(a, b) {
  const pa = String(a || '0').split(/[.\-]/).map(x => Number(x) || 0);
  const pb = String(b || '0').split(/[.\-]/).map(x => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 各端 manifest 附加的发布元数据 */
function extra(platform) {
  const m = meta();
  const p = (m.platforms && m.platforms[platform]) || {};
  return {
    updateMode: p.updateMode || m.updateMode || 'optional',
    minClientVersion: p.minClientVersion || m.minClientVersion || '0.0.0',
    clientVersion: m.clientVersion || '0.0.0',
    buildHash: m.buildHash || '',
    siteVersion: m.siteVersion || 'v0.9.1',
    changelog: (m.changelog || []).slice(0, 8),
    forceUpdate: (p.updateMode || m.updateMode || 'optional') === 'force'
  };
}

/** 旧客户端服务端拦截：只校验带版本头的请求，不影响浏览器/未升级的匿名数据端 */
function enforce(req, res, next) {
  const p = String(req.path || '');
  if (!p.startsWith('/api/')) return next();
  // 更新通道必须始终可达，否则旧客户端连更新包都拿不到
  if (/^\/api\/(android|capture|team-client)\/update\//.test(p)) return next();
  if (p === '/api/health' || p === '/api/platform/v1/errors/report') return next();
  const m = meta();
  const ct = String(req.headers['x-client-type'] || '').trim().toLowerCase();
  // 【2026-12-04】按平台取最低版本，而不是一律用顶层值。
  // 顶层 minClientVersion 是 1.5.x 体系（capture / team-client 的版本号），
  // 安卓主端是 2.1.9 体系 —— 用顶层值判安卓等于没判（2.1.8 > 1.5.2 直接放行）。
  const plat = (m.platforms && ct && m.platforms[ct]) || null;
  const min = String((plat && plat.minClientVersion) || m.minClientVersion || '0.0.0');
  const v = String(req.headers['x-client-version'] || '').trim();
  if (!v) {
    // 旧版原生客户端不带版本头。默认兼容放行；站长把 legacyBlock 置 true
    // 并把 updateMode 设成 force 时，这类请求一律按 0.0.0 判为过旧并拦截。
    if (!m.legacyBlock || !/^(android|capture|team-client)$/.test(ct)) return next();
  }
  if (cmp(v || '0.0.0', min) < 0) {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(426).json({
      error: '客户端版本过旧，请更新后再使用', code: 'CLIENT_TOO_OLD',
      currentVersion: v || '0.0.0', minClientVersion: min, clientVersion: m.clientVersion,
      updateMode: (plat && plat.updateMode) || m.updateMode || 'optional',
      download: '/download/android?v=' + String(min),
    });
  }
  next();
}

module.exports = { meta, extra, enforce, cmp };
