// 用历史真值反推 cmd 220 各数值列的口径
// 用户实测：势力值 2万~5万；历史库 10-27 快照的 power 是 6767~39427（均值 1.7万）
const fs = require('fs');
const initSqlJs = require('sql.js');
const base = 'C:/Users/Administrator/Desktop/同盟战斗模拟器 - 副本 - 副本/server/';

initSqlJs().then(SQL => {
  const al = new SQL.Database(fs.readFileSync(base + 'alliance_data/2.sqlite'));
  const qa = s => { const r = al.exec(s); return r[0] ? r[0].values : []; };
  const rows = qa("SELECT name,power,wu,contribute_week FROM team_user WHERE snap_date LIKE '2026-10-27%'");
  const truth = {};
  rows.forEach(r => { truth[r[0]] = { power: r[1], wu: r[2], cw: r[3] }; });

  // cmd 220 真实样本（8 人，来自 samples/real_cmd220_0.json）
  const p = JSON.parse(fs.readFileSync(base + '../capture-client/samples/real_cmd220_0.json', 'utf8'));
  console.log('cmd220 行数', p.length);
  const col3 = p.map(r => r[3]);
  console.log('\n名字 / 列3原值 / 列3÷1000 / 历史power / 历史wu / 历史cw');
  p.forEach(r => {
    const t = truth[r[2]];
    console.log(
      String(r[2]).padEnd(14),
      String(r[3]).padStart(10),
      String(r[3] / 1000).padStart(9),
      ' | ', t ? `${t.power} / ${t.wu} / ${t.cw}` : '(历史无此人)'
    );
  });
  // 统计：列3/1000 与历史 power 的相关性
  const pairs = p.map(r => ({ n: r[2], v: r[3] / 1000, t: truth[r[2]] })).filter(x => x.t);
  console.log('\n列3÷1000 vs 历史power:');
  pairs.forEach(x => console.log('  ', x.n.padEnd(14), '帧值', String(x.v).padStart(9), '历史power', String(x.t.power).padStart(7), '差', x.v - x.t.power));
  // 也看看列3 是否与历史 power 成正比
  if (pairs.length >= 2) {
    const r1 = pairs[0].v / pairs[0].t.power;
    console.log('\n比值示例', pairs.map(x => (x.v / x.t.power).toFixed(3)).join(' '));
  }
  console.log('\n历史 power 分布:');
  const ps = rows.map(r => r[1]);
  console.log('  min', Math.min(...ps), 'max', Math.max(...ps), 'avg', Math.round(ps.reduce((a, b) => a + b, 0) / ps.length));
}).catch(e => console.error('ERR', e));
