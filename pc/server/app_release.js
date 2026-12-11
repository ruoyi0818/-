/* app_release.js — 新版客户端安装包发布信息
 * ==================================================================
 * 为什么需要：有些改动落在原生层（Kotlin / 主进程 / 打包资源），
 * 热更清单只能换 html/js，改不动 dex 和 so。以前只能让用户自己去
 * 官网找安装包，绝大多数人根本不会去。
 *
 * 这里把「最新安装包」作为元数据挂进三端 manifest 的 app 字段：
 *   { versionCode, versionName, file, size, sha256, url, force, note }
 * 客户端比对本地 versionCode / 版本号，需要装新包时直接走
 * 「应用内下载 → 拉起系统安装器」，不再依赖用户手动找文件。
 *
 * 数据来源：deploy/app_versions.json（由 deploy/gen_app_versions.py 出包后生成）
 *   —— sha256 在出包时算好写进 JSON，服务端只读 JSON + stat 文件大小，
 *      绝不在这里对 40MB 的 APK 做哈希（这台机器磁盘慢，同步读会堵事件循环）。
 */
const fs = require('fs');
const path = require('path');

const FILE = path.resolve(__dirname, '..', 'deploy', 'app_versions.json');
const OFFICIAL_DIR = path.resolve(__dirname, 'uploads', 'official');

let cache = null;
let cacheMtime = 0;

function conf() {
  try {
    const st = fs.statSync(FILE);
    if (!cache || st.mtimeMs !== cacheMtime) {
      cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cacheMtime = st.mtimeMs;
    }
  } catch (e) { cache = cache || {}; }
  return cache || {};
}

/** 该 key 对应的下载入口（与 download_hub 的 key 对齐）；新壳等内部包无入口 */
const URLS = {
  android: '/download/android',
  'android-query': '/download/android-query',
  'win-query': '/download/win-query',
  'win-capture': '/download/win-capture',
};

/**
 * 取某个端的最新包信息。
 * 返回 null 表示「没有可推送的包」（没配置 / 文件不在盘上），
 * 客户端见到 null 就只走原有热更，不会误报「有新版本」。
 */
function info(key) {
  const apps = (conf().apps) || {};
  const a = apps[key];
  if (!a || !a.file) return null;
  const base = URLS[key];
  if (!base) return null;
  // 【2026-11-26】下载地址带 ?v=<版本>：固定 /download/android 会被部分手机浏览器 /
  // 系统下载器按 URL 命中本地已下载的旧包（「点了下载，装完还是旧版本」）。
  // 版本号进 query 后每次发版都是新 URL；签名 payload 用的就是这个 url，前后一致。
  const url = base + '?v=' + encodeURIComponent(String(a.versionName || a.versionCode || '') || '0');
  const fp = path.join(OFFICIAL_DIR, String(a.file));
  let size = Number(a.size) || 0;
  try {
    const st = fs.statSync(fp);
    // 以磁盘实际大小为准：文件被替换但 JSON 忘了重算时，宁可标 stale 也不发错包
    if (!size) size = st.size;
    if (size !== st.size) {
      return { versionCode: Number(a.versionCode) || 0, versionName: String(a.versionName || ''),
        file: String(a.file), size: st.size, sha256: '', url,
        force: !!a.force, note: String(a.note || ''), stale: true };
    }
  } catch (e) {
    return null;
  }
  return {
    versionCode: Number(a.versionCode) || 0,
    versionName: String(a.versionName || ''),
    file: String(a.file),
    size,
    sha256: String(a.sha256 || ''),
    url,
    force: !!a.force,
    note: String(a.note || ''),
    minVersionCode: Number(a.minVersionCode) || 0,
    releasedAt: String(a.releasedAt || ''),
  };
}

/** manifest 用：拿不到就是 null，前端判断更简单 */
function attach(key) {
  const i = info(key);
  // stale（大小对不上）不发，避免客户端下到半截包
  if (!i || i.stale || !i.sha256) return null;
  return i;
}

module.exports = { info, attach, FILE };
