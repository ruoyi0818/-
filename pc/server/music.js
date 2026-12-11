// music.js — 网易云音乐公开接口代理：搜索 / 曲目信息 / 歌词 / 播放地址
// 只访问 music.163.com 的公开接口，不接受任意 URL，避免 SSRF。
// 播放地址走 302 跳转到网易云 CDN：VIP/付费曲目拿不到地址时返回可读错误。
const express = require('express');
const router = express.Router();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const HOST = 'https://music.163.com';
const TIMEOUT = 10000;

function sendJson(res, payload) {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}
function songId(raw) {
  const text = String(raw == null ? '' : raw);
  const hit = text.match(/\d{3,15}/);
  if (!hit) return null;
  const n = Number(hit[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ---------- 简易内存缓存（元数据/歌词；播放地址不缓存，链接本身有时效） ---------- */
const cache = new Map();
const TTL = 60 * 60 * 1000;
function cached(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > (hit.ttl || TTL)) { cache.delete(key); return null; }
  return hit.val;
}
function store(key, val, ttl) {
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), val, ttl: ttl || TTL });
  return val;
}

async function ncm(url, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetch(url, Object.assign({
      redirect: 'manual',
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Referer: HOST + '/', Accept: 'application/json, text/plain, */*' }
    }, init || {}));
    return res;
  } finally {
    clearTimeout(timer);
  }
}
async function ncmJson(url, init) {
  const res = await ncm(url, init);
  const text = await res.text();
  if (!text.trim()) { const e = new Error('网易云接口无响应内容'); e.status = 502; throw e; }
  try { return JSON.parse(text); }
  catch (err) { const e = new Error('网易云接口返回异常'); e.status = 502; throw e; }
}

function mapSong(s) {
  const album = s.album || s.al || {};
  const rawDuration = Number(s.duration || s.dt || 0);
  return {
    id: s.id,
    name: s.name || '',
    artists: (s.artists || s.ar || []).map(a => a.name).filter(Boolean).join(' / '),
    album: album.name || '',
    picUrl: album.picUrl || (album.pic ? 'https://p1.music.126.net/' + album.pic + '/' + (album.picId || 0) + '.jpg' : ''),
    // 网易云不同接口一会儿给秒一会儿给毫秒；单曲时长不可能超过 5000 秒，按这个界限统一成毫秒
    duration: rawDuration > 0 && rawDuration < 5000 ? Math.round(rawDuration * 1000) : rawDuration,
    fee: Number(s.fee || 0)
  };
}

/* ---------- LRC 解析 ---------- */
// 网易云有一大类曲子（纯音乐、器乐、原声）的 "歌词" 其实是没有时间轴的纯文本，
// 内容是作曲/编曲/演奏名单。以前这种整段被丢掉，前端只能显示「暂无歌词」。
// 现在退化成静态行：按曲目时长把每行均分铺开，让它们也能一行一行滚出来。
function parseLrc(text, durationMs) {
  const lines = [];
  const plain = [];
  String(text || '').split(/\r?\n/).forEach(row => {
    if (!row.trim()) return;
    const marks = row.match(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g);
    const txt = row.replace(/\[[^\]]*\]/g, '').trim();
    if (!marks) { if (txt) plain.push(txt); return; }
    if (!txt) return;
    marks.forEach(mark => {
      const m = mark.match(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/);
      const ms = m[3] ? Number(('0.' + m[3]).slice(0, 4)) * 1000 : 0;
      lines.push({ t: Number(m[1]) * 60 + Number(m[2]) + ms / 1000, txt });
    });
  });
  if (lines.length) return lines.sort((a, b) => a.t - b.t);
  if (!plain.length) return [];
  // 无时间轴：留下 2 秒开场余量，其余按行均分；没有时长就按每行 4 秒估
  const total = Number(durationMs) > 0 ? Number(durationMs) / 1000 : plain.length * 4 + 2;
  const span = Math.max(total - 2, plain.length);
  const step = span / plain.length;
  return plain.map((txt, i) => ({ t: Number((2 + i * step).toFixed(2)), txt, static: true }));
}

function wrap(fn) {
  return async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
      if (res.headersSent) return;
      const code = err && (err.status === 400 || err.status === 502) ? err.status : 500;
      res.status(code);
      sendJson(res, { error: (err && err.message) || '音乐服务暂时不可用' });
    }
  };
}

/* ---------- 批量曲目元数据（歌单 / 粘贴链接都要用） ---------- */
function parseIds(raw, cap = 200) {
  const out = [], seen = new Set();
  (String(raw || '').match(/\d{3,15}/g) || []).forEach(part => {
    const n = Number(part);
    if (n > 0 && !seen.has(n)) { seen.add(n); out.push(n); }
  });
  return out.slice(0, cap);
}

async function songsByIds(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const j = await ncmJson(HOST + '/api/v3/song/detail?c='
      + encodeURIComponent(JSON.stringify(chunk.map(id => ({ id }))))
      + '&ids=' + encodeURIComponent('[' + chunk.join(',') + ']') + '&csrf_token=');
    (((j || {}).songs) || []).forEach(s => out.push(mapSong(s)));
  }
  return out;
}

/* ---------- 搜索 ---------- */
router.get('/search', wrap(async (req, res) => {
  const kw = String(req.query.kw || '').trim();
  if (!kw) return sendJson(res, { songs: [] });
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 30);
  const key = 'search:' + kw + ':' + limit;
  const hit = cached(key);
  if (hit) return sendJson(res, hit);
  const j = await ncmJson(HOST + '/api/search/get/web', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 's=' + encodeURIComponent(kw) + '&type=1&offset=0&limit=' + limit + '&total=true&csrf_token='
  });
  const songs = (((j || {}).result || {}).songs || []).map(mapSong);
  sendJson(res, store(key, { songs }));
}));

/* ---------- 歌单：粘贴歌单链接或 ID，取全部曲目 ---------- */
router.get('/playlist', wrap(async (req, res) => {
  const id = songId(req.query.id || req.query.url);
  if (!id) { res.status(400); return sendJson(res, { error: '请粘贴网易云歌单链接或歌单 ID' }); }
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const key = 'playlist:' + id + ':' + limit;
  const hit = cached(key);
  if (hit) return sendJson(res, hit);
  const j = await ncmJson(HOST + '/api/v6/playlist/detail?id=' + id + '&n=' + limit + '&s=0&csrf_token=', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'id=' + id + '&n=' + limit + '&s=0&csrf_token='
  });
  const pl = (j || {}).playlist || {};
  const ids = (pl.trackIds || []).map(t => Number(t && t.id)).filter(n => n > 0);
  const fallback = (pl.tracks || []).map(mapSong);
  const songs = ids.length ? await songsByIds(ids.slice(0, limit)) : fallback;
  if (!pl.name && !songs.length) { res.status(502); return sendJson(res, { error: '歌单为空或不存在' }); }
  sendJson(res, store(key, {
    playlist: { id: pl.id || id, name: pl.name || '未命名歌单', trackCount: pl.trackCount || songs.length },
    songs
  }));
}));

/* ---------- 批量曲目：粘贴多首歌曲链接或 ID ---------- */
router.get('/songs', wrap(async (req, res) => {
  const ids = parseIds(req.query.ids || req.query.text || '');
  if (!ids.length) { res.status(400); return sendJson(res, { error: '未识别到歌曲 ID，请粘贴歌曲链接' }); }
  const key = 'songs:' + ids.join(',');
  const hit = cached(key);
  if (hit) return sendJson(res, hit);
  sendJson(res, store(key, { songs: await songsByIds(ids) }));
}));

/* ---------- 曲目信息 + 歌词 ---------- */
router.get('/track', wrap(async (req, res) => {
  const id = songId(req.query.id);
  if (!id) { res.status(400); return sendJson(res, { error: '缺少歌曲 ID' }); }
  const key = 'track:' + id;
  const hit = cached(key);
  if (hit) return sendJson(res, hit);
  const [detail, lyric] = await Promise.all([
    ncmJson(HOST + '/api/song/detail/?id=' + id + '&ids=' + encodeURIComponent('[' + id + ']') + '&csrf_token='),
    ncmJson(HOST + '/api/song/lyric?id=' + id + '&lv=-1&kv=-1&tv=-1&csrf_token=').catch(() => null)
  ]);
  const raw = ((detail || {}).songs || [])[0];
  if (!raw) { res.status(404); return sendJson(res, { error: '未找到该歌曲' }); }
  const track = mapSong(raw);
  track.lyric = parseLrc(lyric && lyric.lrc && lyric.lrc.lyric, track.duration);
  // 翻译歌词（tv=-1 已随上面接口一起请求）
  track.tlyric = parseLrc(lyric && lyric.tlyric && lyric.tlyric.lyric, track.duration);
  // 取不到歌词（网易云偶发抽风 / 接口限流）时只缓存 3 分钟，
  // 否则一次失败会把「暂无歌词」锁死一小时，越等越像功能坏了
  const ttl = track.lyric.length ? TTL : 3 * 60 * 1000;
  sendJson(res, store(key, { track }, ttl));
}));

/* ---------- 播放地址：302 到网易云 CDN ---------- */
router.get('/stream', wrap(async (req, res) => {
  const id = songId(req.query.id);
  if (!id) { res.status(400); return sendJson(res, { error: '缺少歌曲 ID' }); }
  const outer = HOST + '/song/media/outer/url?id=' + id + '.mp3';
  let target = '';
  try {
    const probe = await ncm(outer);
    if (probe.status >= 300 && probe.status < 400) target = probe.headers.get('location') || '';
  } catch (err) { /* 视为取不到地址 */ }
  if (!/^https?:\/\/[\w.-]*music\.126\.net\//i.test(target)) {
    res.status(404);
    return sendJson(res, { error: '该歌曲为 VIP 或版权受限内容，无法直接播放，请换一首免费曲目' });
  }
  res.redirect(302, target);
}));

module.exports = { router };
