/* hot_sign.js — 热更 manifest 签名（防中间人替换热更包）
 * ==================================================================
 * 私钥 deploy/hotupdate_private.pem 只在服务端；公钥 DER 内置各端客户端。
 *
 * 签名覆盖 version + 每个文件的 name:sha256。攻击者在传输中替换任一
 * 文件或改版本号都会导致验签失败；客户端下载后还必须逐文件比对 sha256，
 * 两者缺一不可：
 *   - 只验签不校文件 → 可替换单个文件而保留原 manifest
 *   - 只校文件不验签 → 可连 manifest 带文件一起换
 *
 * Payload 格式（跨语言重建，分隔符 |，白名单文件名不含 |）：
 *   STZB-HU-V1|<version>|<name>:<sha256>|<name>:<sha256>|...
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY_FILE = path.resolve(__dirname, '..', 'deploy', 'hotupdate_private.pem');
let cachedKey = null;
let tried = false;

function privateKey() {
  if (!tried) {
    tried = true;
    try { cachedKey = crypto.createPrivateKey(fs.readFileSync(KEY_FILE, 'utf8')); }
    catch (e) { cachedKey = null; }
  }
  return cachedKey;
}

function hasKey() { return !!privateKey(); }

function payload(version, files) {
  const parts = ['STZB-HU-V1', String(version)];
  for (const f of (Array.isArray(files) ? files : [])) {
    parts.push(String(f.name || '') + ':' + String(f.sha256 || ''));
  }
  return parts.join('|');
}

/** 返回 base64 签名；私钥缺失时返回 null（客户端应 fail-closed 拒绝更新） */
function sign(version, files) {
  const key = privateKey();
  if (!key) return null;
  return crypto.sign('sha256', Buffer.from(payload(version, files), 'utf8'), {
    key,
    padding: crypto.constants.RSA_PKCS1_PADDING
  }).toString('base64');
}

/** 给 manifest 对象附加 sig 字段（不改原有语义） */
function withSig(man) {
  if (!man || typeof man !== 'object' || !Array.isArray(man.files)) return man;
  const s = sign(man.version, man.files);
  if (s) man.sig = s;
  else man.sigError = '服务端签名密钥不可用';
  return man;
}

/* ---------- 新版安装包（APK / EXE）签名 ----------
 * 单独一段 payload，不混进 STZB-HU-V1：
 *   1) 已发布的旧客户端只验 STZB-HU-V1，多一个 app 字段不该让它整包拒绝；
 *   2) 安装包整包下载，攻击者能改的只有 versionCode / sha256 / url，
 *      这三项连 size 一起签，篡改任意一项客户端都不会装。
 * 格式：STZB-APP-V1|<key>|<versionCode>|<size>|<sha256>|<url>
 */
const APP_PREFIX = 'STZB-APP-V1';

function appPayload(key, a) {
  return [
    APP_PREFIX,
    String(key || ''),
    String((a && a.versionCode) || 0),
    String((a && a.size) || 0),
    String((a && a.sha256) || ''),
    String((a && a.url) || ''),
  ].join('|');
}

function signApp(key, a) {
  const k = privateKey();
  if (!k || !a) return null;
  return crypto.sign('sha256', Buffer.from(appPayload(key, a), 'utf8'), {
    key: k,
    padding: crypto.constants.RSA_PKCS1_PADDING
  }).toString('base64');
}

/** 给 manifest.app 附加 sig；拿不到密钥就整个 app 置空（宁可不推，也不推未签名的包） */
function attachApp(man, key) {
  const appRelease = require('./app_release');
  if (!man || typeof man !== 'object') return man;
  const a = appRelease.attach(key);
  if (!a) return man;
  const s = signApp(key, a);
  if (!s) return man;           // 私钥不可用 → 不暴露安装包，客户端继续走热更
  man.app = Object.assign({}, a, { key, sig: s });
  return man;
}

module.exports = { sign, payload, withSig, signApp, appPayload, attachApp, hasKey, KEY_FILE };
