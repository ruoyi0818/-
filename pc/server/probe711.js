// 验证 cmd 711 / 3909 的成员对象布局，用历史库 10-27 真值反推每一列的含义
const fs = require('fs');
const initSqlJs = require('sql.js');
const base = 'C:/Users/Administrator/Desktop/同盟战斗模拟器 - 副本 - 副本/server/';

function findMembers(s) {
  const out = [];
  const re = /"([^"]{1,24}#\d{3,10})"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const tail = m.index;
    const name = m[1].replace(/#\d+$/, '');
    const plain = s.lastIndexOf('"' + name + '"', tail);
    if (plain < 0) continue;
    const start = s.lastIndexOf('[', plain);
    if (start < 0) continue;
    let depth = 0, end = -1, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) continue;
    try {
      const arr = JSON.parse(s.slice(start, end + 1).replace(/([{,]\s*)(\d+)(\s*:)/g, '$1"$2"$3'));
      if (Array.isArray(arr) && arr.length > 30) out.push({ name, arr });
    } catch (e) {}
  }
  return out;
}

initSqlJs().then(SQL => {
  const main = new SQL.Database(fs.readFileSync(base + 'data.sqlite'));
  const al = new SQL.Database(fs.readFileSync(base + 'alliance_data/2.sqlite'));
  const qm = s => { const r = main.exec(s); return r[0] ? r[0].values : []; };
  const qa = s => { const r = al.exec(s); return r[0] ? r[0].values : []; };

  const truth = {};
  qa("SELECT name,power,wu,contribute_week FROM team_user WHERE snap_date LIKE '2026-10-27%'")
    .forEach(r => { truth[r[0]] = { power: r[1], wu: r[2], cw: r[3] }; });
  // 帧里的名字可能带不可见字符/全角差异，做归一化匹配
  const norm = x => String(x).replace(/[\u200b-\u200f\ufeff]/g, '').trim();
  const truthNorm = {};
  for (const k of Object.keys(truth)) truthNorm[norm(k)] = truth[k];
  console.log('真值成员数', Object.keys(truth).length);

  for (const cmd of [220, 5026, 949, 2100]) {
    const rows = qm('SELECT sample FROM pcap_frame_probe WHERE cmd=' + cmd + ' ORDER BY size DESC LIMIT 1');
    if (!rows.length) continue;
    const mem = findMembers(String(rows[0][0]));
    console.log('\n########## cmd', cmd, '成员', mem.length);

    // 对每个在历史库里有真值的成员，逐列比较
    const hit = mem.filter(m => truthNorm[norm(m.name)]);
    console.log('其中历史库有真值的:', hit.length, hit.map(h => h.name).join(' / '));
    if (!hit.length) continue;

    const len = hit[0].arr.length;
    for (let i = 0; i < len; i++) {
      const vals = hit.map(h => h.arr[i]);
      // 该列是否全为数字
      const allNum = vals.every(v => typeof v === 'number');
      if (!allNum) continue;
      // 与三个真值列做相关性：完全相等的命中数
      const eqP = hit.filter(h => h.arr[i] === truthNorm[norm(h.name)].power).length;
      const eqW = hit.filter(h => h.arr[i] === truthNorm[norm(h.name)].wu).length;
      const eqC = hit.filter(h => h.arr[i] === truthNorm[norm(h.name)].cw).length;
      const near = hit.filter(h => {
        const t = truthNorm[norm(h.name)];
        return [t.power, t.wu, t.cw].some(x => x && Math.abs(h.arr[i] - x) / Math.max(x, 1) < 0.02);
      }).length;
      const uniq = new Set(vals).size;
      console.log(
        String(i).padStart(3),
        '样本值[' + hit.slice(0, 4).map(h => h.arr[i]).join(',') + ']',
        'uniq=' + uniq,
        'eqPower=' + eqP, 'eqWu=' + eqW, 'eqCW=' + eqC, 'nearAny=' + near
      );
    }
    // 打印一个真值成员 + 一个无真值成员的并列对照
    const withT = hit[0], without = mem.find(m => !truthNorm[norm(m.name)]);
    console.log('\n--- 有真值:', withT.name, JSON.stringify(truthNorm[norm(withT.name)]));
    console.log(JSON.stringify(withT.arr));
    if (without) { console.log('\n--- 无真值:', without.name); console.log(JSON.stringify(without.arr)); }
  }
}).catch(e => console.error('ERR', e));
