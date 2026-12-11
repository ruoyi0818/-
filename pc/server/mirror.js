/* mirror.js — 对象存储镜像（302 重定向 + 限流闸门 + 签名 URL）
 * ==================================================================
 * 把热更请求 302 到阿里 OSS 香港桶（kehuduan1027），国内直连机房下载。
 *
 * 防刷钱三层（2026-11-27）：
 *   1. 限流闸门：每 IP 每分钟 N 次 + 全局每分钟 M 次，超限直接回落本站直出
 *      （本站是自家带宽不花钱），OSS 流量费上限被全局闸门锁死。
 *   2. 签名 URL：桶为私有读，302 的 URL 带 HMAC-SHA1 签名、默认 10 分钟过期——
 *      链接就算被分享/盗链，几分钟内失效，且必须经过本站限流才能拿到新签名。
 *   3. 阿里云控制台侧的费用告警/余额停服是最后兜底（人工操作，见部署清单）。
 *
 * 配置 deploy/download_mirrors.json：
 *   { "enabled": true, "base": "https://<桶域名>", "packages": false,
 *     "limits": { "perIpPerMin": 8, "globalPerMin": 150 }, "signTtl": 600 }
 *   base 为空 / enabled false / 文件不存在 → 一律回落本站直出（镜像永远可选）。
 *   packages 默认 false：安装包（APK/EXE）不上镜像，只有显式 true 才走 302。
 *
 * 签名密钥 deploy/.mirror_ak.json（不入任何热更/发布白名单）：
 *   { "ak": "LTAI...", "sk": "...", "bucket": "kehuduan1027" }
 *   缺失 → 退回公有读直链（桶必须公有读，否则 403）；桶改私有后必须配此文件。
 *
 * 对象名规则（storage_sync.py 上传时按同名规则放）：
 *   热更：hot/<端-型>/<相对路径>            如 hot/capture/ui/index.html
 *
 * 302 只对 HTTPS 来源 + GET + 无 Range 生效：
 *   - 安卓 HttpURLConnection 不跟随 http→https 跨协议重定向，局域网直连走本地反而快；
 *   - 断点续传（Range）走本地，保证单机内一致性。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIRRORS_FILE = path.resolve(__dirname, '..', 'deploy', 'download_mirrors.json');
const AK_FILE = path.resolve(__dirname, '..', 'deploy', '.mirror_ak.json');

let _cache = null;
let _mtime = 0;
let _akCache = null;
let _akMtime = 0;

function readConfig() {
  try {
    const st = fs.statSync(MIRRORS_FILE);
    if (!_cache || st.mtimeMs !== _mtime) {
      _cache = JSON.parse(fs.readFileSync(MIRRORS_FILE, 'utf8'));
      _mtime = st.mtimeMs;
    }
  } catch (e) { _cache = null; }
  const cfg = _cache || {};
  const base = String(cfg.base || '').replace(/\/+$/, '');
  if (cfg.enabled === false || !/^https:\/\//.test(base)) return null;
  // packages：安装包镜像开关（显式 true 才启用）。
  // 【2026-12-02】安装包也走镜像了：生产机上行只有 ~10Mbps，41MB 的 APK 直出
  // 实测 806KB/s（约 55 秒），并发也压不过 1.3MB/s；香港桶单连 1.14MB/s、8 并发 2.5MB/s。
  // 注意 OSS 默认域名禁止分发 .apk（ApkDownloadForbidden），所以对象名统一改成 .bin，
  // 客户端按自己的文件名落盘，不影响安装（见 packageObjectKey）。
  const lim = cfg.limits || {};
  return {
    base: base,
    packages: cfg.packages === true,
    // packageKeys：只镜像这些下载项（不填 = 全部）。目前只放 android，
    // 免得 90MB 的 EXE 也吃 OSS 流量费。
    packageKeys: Array.isArray(cfg.packageKeys) ? cfg.packageKeys.map(String) : null,
    perIpPerMin: Math.max(1, Number(lim.perIpPerMin) || 8),
    globalPerMin: Math.max(1, Number(lim.globalPerMin) || 150),
    signTtl: Math.max(60, Number(cfg.signTtl) || 600),
  };
}

function readAk() {
  try {
    const st = fs.statSync(AK_FILE);
    if (!_akCache || st.mtimeMs !== _akMtime) {
      const j = JSON.parse(fs.readFileSync(AK_FILE, 'utf8'));
      _akCache = (j.ak && j.sk) ? { ak: String(j.ak), sk: String(j.sk), bucket: String(j.bucket || '') } : null;
      _akMtime = st.mtimeMs;
    }
  } catch (e) { _akCache = null; }
  return _akCache;
}

function isHttpsReq(req) {
  if (req.secure) return true;
  return /https/i.test(String((req.headers && req.headers['x-forwarded-proto']) || ''));
}

/* ---------- 限流闸门（滑动分钟窗口，超限 → 回落本站，不产生 OSS 流量） ---------- */
const ipCount = new Map();   // ip -> {n, resetAt}
let global_ = { n: 0, resetAt: 0 };
let _lastSweep = 0;

function sweep(now) {
  if (now - _lastSweep < 60000) return;
  _lastSweep = now;
  for (const [k, v] of ipCount) if (v.resetAt <= now) ipCount.delete(k);
}

// 返回 {ok:true} 或 {ok:false, retry:N}；stats 用于测试注入。
function gate(ip, now, stats) {
  const cfg = readConfig();
  if (!cfg) return { ok: true };
  now = now || Date.now();
  stats = stats || { ipCount: ipCount, global: global_ };
  sweep(now);
  if (!stats.global.resetAt || stats.global.resetAt <= now) {
    stats.global = { n: 0, resetAt: now + 60000 };
  }
  stats.global.n++;
  if (stats.global.n > cfg.globalPerMin) {
    return { ok: false, retry: Math.ceil((stats.global.resetAt - now) / 1000) };
  }
  let rec = stats.ipCount.get(ip);
  if (!rec || rec.resetAt <= now) rec = { n: 0, resetAt: now + 60000 };
  rec.n++;
  stats.ipCount.set(ip, rec);
  if (rec.n > cfg.perIpPerMin) {
    return { ok: false, retry: Math.ceil((rec.resetAt - now) / 1000) };
  }
  return { ok: true };
}

/* ---------- 阿里 OSS V1 签名 URL（桶私有读时直链必须带签名） ---------- */
function signedUrl(objectKey, expiresAt, ak, sk, bucket, host) {
  const expires = Math.floor(expiresAt / 1000);
  const resource = '/' + bucket + '/' + String(objectKey);
  const toSign = 'GET\n\n\n' + expires + '\n' + resource;
  const sig = crypto.createHmac('sha1', sk).update(toSign).digest('base64');
  const q = [
    'OSSAccessKeyId=' + encodeURIComponent(ak),
    'Expires=' + expires,
    'Signature=' + encodeURIComponent(sig),
  ].join('&');
  return host + '/' + objectKey.split('/').map(encodeURIComponent).join('/') + '?' + q;
}

// 有 AK 配置 → 返回带签名的 URL；无 AK → 返回公有读裸直链（桶必须公有读）。
// ttlSec 可覆盖配置里的 signTtl（热更清单里下发的一批 URL 要覆盖整次下载，
// 用 600 秒会因为「下到一半 URL 过期 → 403」被客户端判成整包失败）。
function ossUrl(objectKey, ttlSec) {
  const cfg = readConfig();
  if (!cfg) return null;
  const ttl = Math.max(60, Number(ttlSec) || cfg.signTtl);
  const a = readAk();
  if (a && a.ak && a.sk) {
    return signedUrl(objectKey, Date.now() + ttl * 1000, a.ak, a.sk,
      a.bucket || 'kehuduan1027', cfg.base);
  }
  return cfg.base + '/' + objectKey.split('/').map(encodeURIComponent).join('/');
}

// mirrorKey → OSS 对象名。不认识的 key 返回 null（回落本地）。
function hotObjectKey(mirrorKey) {
  const m = /^(android|team-client|capture):(.+)$/.exec(String(mirrorKey || ''));
  if (!m) return null;
  const rest = m[2];
  if (m[1] === 'android') {
    const pm = /^(app|shell|teams):(.+)$/.exec(rest);
    if (!pm) return null;
    return 'hot/android-' + pm[1] + '/' + pm[2].replace(/^\/+/, '');
  }
  return 'hot/' + m[1] + '/' + rest.replace(/^\/+/, '');
}

/** 安装包 → OSS 对象名。APK 必须改后缀：OSS 默认域名对 .apk 直接返回
 *  ApkDownloadForbidden（2023 年起阿里/腾讯/华为都禁新桶分发安装包）。
 *  改成 .bin 后按 octet-stream 下发，客户端本来就用自己算的文件名落盘，
 *  扩展名不影响 sha256 校验与安装器。EXE 不拦，保持原名。 */
function packageObjectKey(filename) {
  const n = String(filename || '').replace(/^\/+/, '');
  if (!n) return null;
  if (/\.apk$/i.test(n)) return 'pkg/' + n.replace(/\.apk$/i, '') + '.bin';
  return 'pkg/' + n;
}

/**
 * 安装包镜像地址。
 * @param {string} key  下载项 key（android / android-query / win-*），传空则不做 packageKeys 过滤
 * @param {string} filename 磁盘上的真实文件名
 */
function packageUrl(key, filename) {
  const cfg = readConfig();
  if (!cfg || !cfg.packages || !filename) return null;
  if (cfg.packageKeys && cfg.packageKeys.length && key && cfg.packageKeys.indexOf(String(key)) < 0) return null;
  const k = packageObjectKey(filename);
  if (!k) return null;
  return ossUrl(k);
}

function hotUrl(mirrorKey, ttlSec) {
  const cfg = readConfig();
  if (!cfg) return null;
  const key = hotObjectKey(mirrorKey);
  if (!key) return null;
  return ossUrl(key, ttlSec);
}

function clientIp(req) {
  const fwd = String((req.headers && req.headers['x-forwarded-for']) || '');
  return (fwd.split(',')[0] || '').trim() ||
    (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* 🔴【2026-12-03】热更必须按体积分流，别把每个小文件都 302 到香港桶。
 *
 * 事故现象：用户反馈「热更慢的要死，升安装包版本时更慢，甚至会卡到一半」。
 *
 * 根因（跟带宽、跟对象存储回源都无关，是「每文件两次握手」的结构问题）：
 *   ① 热更清单 41 个文件，客户端串行逐个请求，每个文件都要
 *      客户端 →(跨境)→ 本站 拿 302，再 →(跨境)→ 香港 OSS 拿文件；
 *   ② 客户端的 HttpURLConnection 在 finally 里 disconnect()，连接不复用，
 *      所以 41 个文件 = 41 次 TLS 握手到本站 + 41 次 TLS 握手到香港桶；
 *   ③ 8.36MB 的总量里，两个大文件（brain.js 3.8MB + data.js 1.9MB）占 68%，
 *      剩下 39 个小文件一共只有 2.6MB —— 为这 2.6MB 付 39 次跨境握手，
 *      握手开销（每个 2~4 秒）远大于传输本身。
 *
 * 结论：小文件走本站直出（同一台机器一次 TCP，几十毫秒），大文件才 302 到 OSS
 * 分担上行带宽。默认 1MB 阈值，可用 opts.minSize 覆盖（0 = 全部走镜像，老行为）。
 */
const MIRROR_MIN_SIZE = 1024 * 1024;

// 命中镜像（过闸门）→ 发 302 并返回 true；
// 未配置/限流超限/任何异常 → 调 localHandler()（本站直出，不产生 OSS 费用）。
// opts.size    文件字节数（不传 = 不按体积筛）
// opts.minSize 小于该体积直接本地直出（默认 MIRROR_MIN_SIZE）
function redirectOr(req, res, mirrorKey, localHandler, opts) {
  try {
    const o = opts || {};
    const minSize = Number.isFinite(Number(o.minSize)) ? Number(o.minSize) : MIRROR_MIN_SIZE;
    const size = Number(o.size);
    if (minSize > 0 && Number.isFinite(size) && size > 0 && size < minSize) {
      return localHandler();          // 小文件：本站直出，省掉一次跨境往返
    }
    if (req.method === 'GET' && !req.headers.range && isHttpsReq(req)) {
      const g = gate(clientIp(req));
      if (!g.ok) return localHandler();
      const u = hotUrl(mirrorKey);
      if (u) {
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        return res.redirect(302, u);
      }
    }
  } catch (e) { /* 任何异常都回落本地 */ }
  return localHandler();
}

module.exports = {
  readConfig, readAk, isHttpsReq, gate, signedUrl,
  hotObjectKey, packageUrl, packageObjectKey, hotUrl, redirectOr, clientIp,
  // 测试用：重置限流计数
  _resetGate: function () { ipCount.clear(); global_ = { n: 0, resetAt: 0 }; },
};
