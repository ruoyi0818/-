// 用同源项目 stzbHelper 的权威 cmd103 布局，扫描所有帧样本，
// 找出「31+ 列、名字在 [1]、分组在 [13]、入盟时间在 [30]」的成员行。
const fs = require('fs');
const initSqlJs = require('sql.js');
const base = 'C:/Users/Administrator/Desktop/同盟战斗模拟器 - 副本 - 副本/server/';

function tryParse(text) {
  try { return JSON.parse(text.replace(/([{,]\s*)(\d+)(\s*:)/g, '$1"$2"$3')); } catch (e) { return null; }
}

// 容错：逐个 '[' 起点的片段尝试配平+解析，命中特征就返回
function scanRows(text) {
  const hits = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '[') { i++; continue; }
    let depth = 0, end = -1, inStr = false, esc = false;
    for (let j = i; j < text.length && j < i + 200000; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) { i++; continue; }
    const seg = text.slice(i, end + 1);
    const arr = tryParse(seg);
    if (Array.isArray(arr)) {
      if (looksLikeMember(arr)) hits.push(arr);
      // 若这一段整体不是成员行，则跳过整个内部（避免重复扫描嵌套）
      i = end + 1;
      continue;
    }
    i++;
  }
  return hits;
}

// stzbHelper cmd103 布局特征
function looksLikeMember(a) {
  if (!Array.isArray(a) || a.length < 31) return false;
  if (typeof a[1] !== 'string' || !a[1].length) return false;
  if (!/[\u4e00-\u9fa5]/.test(a[1])) return false;
  if (typeof a[13] !== 'string') return false;      // 分组
  const jt = a[30];
  if (typeof jt !== 'number' || jt < 1400000000 || jt > 2200000000) return false; // 入盟时间
  return true;
}

initSqlJs().then(SQL => {
  const db = new SQL.Database(fs.readFileSync(base + 'data.sqlite'));
  const q = s => { const r = db.exec(s); return r[0] ? r[0].values : []; };
  const rows = q('SELECT cmd,size,sample FROM pcap_frame_probe');
  for (const r of rows) {
    const cmd = r[0], s = String(r[2] || '');
    if (!s) continue;
    const hits = scanRows(s);
    if (hits.length) {
      console.log('\n##### cmd', cmd, '命中成员行', hits.length);
      const h = hits[0];
      console.log('名字=', h[1], '总贡献[2]=', h[2], '本周贡献[7]=', h[7], '势力[8]=', h[8], '武勋[10]=', h[10], '分组[13]=', h[13], '入盟[30]=', h[30]);
      console.log('全部列:', JSON.stringify(h));
    }
  }
  console.log('\n扫描完成');
}).catch(e => console.error('ERR', e));
