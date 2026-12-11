const fs = require('fs');
const initSqlJs = require('sql.js');
const path = 'C:/Users/Administrator/Desktop/同盟战斗模拟器 - 副本 - 副本/server/';

const TRUTH = {
  '昭丨义满离':   { power: 16800, wu: 4238,  cw: 16916 },
  '天师丨菁菁菁': { power: 18091, wu: 9485,  cw: 113389 },
  '柚子味儿':    { power: 17458, wu: 8529,  cw: 26971 },
  '桃花不换酒':  { power: 26176, wu: 14611, cw: 28678 },
  '天师丨依依':   { power: 17336, wu: 11381, cw: 27858 },
  '落魄山丨翼德': { power: 21838, wu: 7346,  cw: 41378 },
};

// 从帧里抽出「玩家对象」：内部是长数组，名字在 index3，末尾有 "名字#数字ID"
function pickPlayerObjects(node, out) {
  if (Array.isArray(node)) {
    if (node.length > 30 && typeof node[3] === 'string' && !node[3].includes(' ')) {
      const tail = node[node.length - 6];
      if (typeof tail === 'string' && /#\d+$/.test(tail)) out.push(node);
    }
    for (const x of node) pickPlayerObjects(x, out);
  }
  return out;
}

function nums(node) {
  const r = [];
  for (let i = 0; i < node.length; i++) {
    const v = node[i];
    if (typeof v === 'number' && Number.isFinite(v)) r.push([i, v]);
  }
  return r;
}

initSqlJs().then(SQL => {
  const main = new SQL.Database(fs.readFileSync(path + 'data.sqlite'));
  const q = s => { const r = main.exec(s); return r[0] ? r[0].values : []; };
  const samples = {};
  for (const r of q('SELECT cmd,sample FROM pcap_frame_probe ORDER BY size DESC')) {
    if (!samples[r[0]] || samples[r[0]].length < String(r[1]).length) samples[r[0]] = String(r[1]);
  }
  // 收集所有玩家对象
  const all = [];
  for (const [cmd, s] of Object.entries(samples)) {
    let p; try { p = JSON.parse(s.replace(/([{,]\s*)(\d+)(\s*:)/g, '$1"$2"$3')); } catch (e) { continue; }
    for (const o of pickPlayerObjects(p, [])) all.push({ cmd: Number(cmd), o });
  }
  // 记录每个名字的「各列索引 -> 值」
  const byName = {};
  for (const { cmd, o } of all) {
    const name = o[3];
    if (!byName[name]) byName[name] = [];
    byName[name].push({ cmd, o });
  }
  console.log('找到玩家对象名字数:', Object.keys(byName).length);
  for (const [name, truth] of Object.entries(TRUTH)) {
    const list = byName[name] || [];
    if (!list.length) { console.log(name, '帧里没有'); continue; }
    console.log('\n=====', name, ' 真值:', JSON.stringify(truth), ' 出现', list.length, '次');
    for (const { cmd, o } of list.slice(0, 2)) {
      console.log('  cmd', cmd, 'len', o.length);
      const cand = nums(o).filter(([i, v]) => v > 0 && v < 1e7 && Math.abs(v) > 0);
      console.log('   ', cand.map(([i, v]) => `${i}:${v}`).join(' '));
    }
  }
}).catch(e => console.error('ERR', e));
