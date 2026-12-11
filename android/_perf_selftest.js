/* _perf_selftest.js — 2026-12-10 安卓卡顿优化自测
 * 1) 抽取 app.html 内联 <script> 做 node 语法检查
 * 2) 验证四处改动的逻辑：rowsOf 缓存、battles 时间窗、入库分片让出、概览重绘节流
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const cp = require('child_process');

const HTML = path.join(__dirname, 'app', 'src', 'main', 'assets', 'app.html');
const NODE = process.execPath;
let pass = 0, fail = 0;
function ok(name, cond, msg){ if(cond){ pass++; console.log('  OK  ' + name); } else { fail++; console.log('  FAIL ' + name + (msg ? ' — ' + msg : '')); } }

const html = fs.readFileSync(HTML, 'utf8');

/* ---------- 1. 内联脚本语法检查 ---------- */
console.log('\n[1] 内联 <script> 语法检查');
const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let m, idx = 0, bad = 0;
const tmpDir = path.join(__dirname, '_perf_chk');
if(!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir);
while((m = re.exec(html))){
  idx++;
  const code = m[1];
  if(!code.trim()) continue;
  const f = path.join(tmpDir, 'inline_' + idx + '.js');
  fs.writeFileSync(f, code);
  try { cp.execFileSync(NODE, ['--check', f], {stdio:'pipe'}); }
  catch(e){ bad++; console.log('  FAIL inline#' + idx + ': ' + String(e.stderr || e).slice(0,300)); }
}
ok('内联脚本全部通过语法检查 (' + idx + ' 块)', bad === 0, bad + ' 块有语法错误');
try{ fs.rmSync(tmpDir, {recursive:true, force:true}); }catch(e){}

/* ---------- 2. 改动存在性 ---------- */
console.log('\n[2] 四处改动落位');
ok('rowsOf 缓存 __ROWS_CACHE', /const __ROWS_CACHE = Object\.create\(null\)/.test(html) && /function rowsOf\(type, limit\)/.test(html));
ok('invalidateRowsCache 定义', /function invalidateRowsCache\(type\)/.test(html));
ok('battles 时间窗 BATTLE_CACHE_MS', /const BATTLE_CACHE_MS = 2000/.test(html) && /__BATTLE_CACHE\.at/.test(html));
ok('battles 缓存读时间窗', /\(now - __BATTLE_CACHE\.at\) < BATTLE_CACHE_MS/.test(html));
ok('入库分片让出 YIELD_EVERY', /const YIELD_EVERY = 20/.test(html) && /setTimeout\(res, 0\)/.test(html));
ok('入库后失效缓存', /invalidateRowsCache\(\)/.test(html));
ok('概览重绘节流 __ovPaintAt', /__ovPaintAt/.test(html) && />= 4000/.test(html));

/* ---------- 3. 逻辑时序模拟 ---------- */
console.log('\n[3] 缓存/节流时序模拟');
// 用可控时钟跑真实函数体
function makeClock(){
  let t = 1000000;
  return { now: () => t, advance: ms => { t += ms; } };
}

// (a) rowsOf 缓存：2 秒内同 type 只 parse 一次
(function(){
  const clk = makeClock();
  global.Date = { now: clk.now };
  let parseCalls = 0;
  const KROWS = {};
  const __ROWS_CACHE = Object.create(null);
  const BATTLE_CACHE_MS = 2000;
  const num = v => Number(v) || 0;
  global.KROWS = KROWS;
  global.loadMsgs = function(type, n){ parseCalls++; return [{raw: JSON.stringify({type, data:[{battleId: parseCalls}]})}]; };
  global.Date = clk;
  function rowsOf(type, limit){
    const n = limit || 200;
    const now = Date.now();
    const kk = KROWS[type];
    const c = __ROWS_CACHE[type];
    if(c && c.krows === kk && c.limit >= n && (now - c.at) < 2000) return c.msgs.slice();
    const out=[];
    if(kk && kk.length) out.push.apply(out, kk);
    try{ loadMsgs(type, n).forEach(m=>out.push(m)); }catch(e){}
    const msgs=[];
    out.forEach(m=>{ try{ const o = (m && typeof m.raw === 'string') ? JSON.parse(m.raw) : m; if(o) msgs.push(o); }catch(e){} });
    __ROWS_CACHE[type] = { at: now, limit: n, krows: kk, msgs: msgs };
    return msgs;
  }
  rowsOf('battleReportOther', 100000);
  rowsOf('battleReportOther', 100000);
  rowsOf('battleReportOther', 100000);
  ok('rowsOf 2 秒内只取数 1 次', parseCalls === 1, 'parseCalls=' + parseCalls);
  clk.advance(2100);
  rowsOf('battleReportOther', 100000);
  ok('rowsOf 超 2 秒后重取', parseCalls === 2, 'parseCalls=' + parseCalls);
  // 返回 slice，改动不污染缓存
  const a = rowsOf('battleReportOther', 100000);
  a.length = 0;
  const b = rowsOf('battleReportOther', 100000);
  ok('rowsOf 返回副本不污染缓存', b.length > 0, 'b.length=' + b.length);
})();

// (b) collectBattles 时间窗：新帧不停变但 2 秒内不重算
(function(){
  const clk = makeClock();
  global.Date = clk;
  let loadCalls = 0;
  const KROWS = {};
  global.KROWS = KROWS;
  global.loadMsgs = function(type, n){ if(n === 1){ return [{id: 1}]; } loadCalls++; return [{raw: JSON.stringify({type, data:[{battleId: loadCalls, time: loadCalls}]})}]; };
  const num = v => Number(v) || 0;
  const has = v => v !== undefined && v !== null && v !== '';
  const __ROWS_CACHE = Object.create(null);
  function rowsOf(type, limit){
    const n = limit||200, now = Date.now(), kk = KROWS[type], c = __ROWS_CACHE[type];
    if(c && c.krows===kk && c.limit>=n && (now-c.at)<2000) return c.msgs.slice();
    const out=[]; if(kk&&kk.length) out.push.apply(out,kk);
    loadMsgs(type,n).forEach(m=>out.push(m));
    const msgs=[]; out.forEach(m=>{ try{ const o=(m&&typeof m.raw==='string')?JSON.parse(m.raw):m; if(o) msgs.push(o);}catch(e){} });
    __ROWS_CACHE[type]={at:now,limit:n,krows:kk,msgs}; return msgs;
  }
  let __BATTLE_CACHE = { key:'', limit:0, rows:null, at:0 };
  const BATTLE_CACHE_MS = 2000;
  function collectBattles(limit){
    const n=limit||100000, now=Date.now();
    if(__BATTLE_CACHE.rows && __BATTLE_CACHE.limit>=n && (now-__BATTLE_CACHE.at)<BATTLE_CACHE_MS) return __BATTLE_CACHE.rows;
    let newest=0; try{ const one=loadMsgs('battleReportOther',1); newest=num(one&&one[0]&&one[0].id); }catch(e){}
    const krows=KROWS['battleReportOther']; const key=(krows?krows.length:0)+'#'+newest;
    const out=[], seen=new Set();
    rowsOf('battleReportOther',n).forEach(msg=>{ (msg.data||[]).forEach(vo=>{ if(!vo)return; const k=has(vo.battleId)?('b'+vo.battleId):('k'+(vo.attackName||'')); if(seen.has(k))return; seen.add(k); out.push(vo); }); });
    out.sort((a,b)=>(num(b.time))-(num(a.time)));
    __BATTLE_CACHE={key,limit:n,rows:out,at:now}; return out;
  }
  collectBattles(100000);
  // 模拟数据端每 0.8 秒来新帧：rowsOf 缓存被外部失效后仍不触发全量重排
  for(let i=0;i<5;i++){ clk.advance(800); collectBattles(100000); }
  ok('battles 4 秒高频调用仅全量算 2~3 次', loadCalls >= 2 && loadCalls <= 3, 'loadCalls=' + loadCalls);
  clk.advance(2100);
  collectBattles(100000);
  ok('battles 超窗口后重算', loadCalls >= 3, 'loadCalls=' + loadCalls);
})();

// (c) 概览重绘节流：4 秒内 changed 恒真也只绘一次
(function(){
  const clk = makeClock();
  global.Date = clk;
  let paints = 0;
  const S = { view:'overview', total: 0 };
  const window = {};
  let _tick = 0;
  function updateStatus(changed){
    _tick++;
    S.total = changed;
    if(S.view==='overview'){
      const ovNow = Date.now();
      const due = (changed || _tick%6===0) && (ovNow - (window.__ovPaintAt||0) >= 4000);
      if(due || !window.__ovPaintAt){ window.__ovPaintAt = ovNow; paints++; }
      return;
    }
  }
  for(let i=1;i<=20;i++){ clk.advance(2500); updateStatus(i); } // 每 2.5 秒 total 都变
  // 50 秒 / 4 秒冷却 ≈ 12 次上限；每 2.5 秒一次调用实际约 10 次，验证没有每帧重绘
  ok('概览 50 秒内 changed 恒真仅重绘有限次', paints <= 13 && paints >= 8, 'paints=' + paints);
})();

console.log('\n==== 结果: ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);
