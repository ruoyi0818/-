// site_mode_check.js —— 安卓端「站点模式」链路自测
//
// 目的：安卓端改成直连网站服务器之后，最容易坏的是「取数到底走没走站点」。
// 这个脚本在 Node 里搭一个跟安卓 WebView 一样的最小环境
// （window / STZB 桥 / core.js），用真实站点 + 真实令牌跑一遍安卓端实际会调的接口，
// 确认拿到的是站点库里的真实数据，而不是本机那份快照。
//
// 用法：
//   node site_mode_check.js <token> [站点地址]
//   token 省略时从 %LOCALAPPDATA%/StzbAssistant/session.json 里读（桌面端登录态）

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ASSETS = path.resolve(__dirname, '..', 'app', 'src', 'main', 'assets');

function pickToken() {
  if (process.argv[2]) return process.argv[2];
  const p = path.join(process.env.LOCALAPPDATA || '', 'StzbAssistant', 'session.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')).token || '';
  } catch (e) {
    return '';
  }
}

const TOKEN = pickToken();
const BASE = (process.argv[3] || 'https://example.invalid').replace(/\/+$/, '');

if (!TOKEN) {
  console.error('没有 token。先在桌面端登录一次，或用参数传进来。');
  process.exit(2);
}

/* ---------------- 搭一个跟安卓 WebView 一样的沙箱 ---------------- */

const sandbox = {
  console, Promise, Date, JSON, Object, Array, String, Number, Math, Error, Boolean,
  isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: (u, o) => fetch(u, o),
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;

// app.html 里的 statusOf()（core.js 的 cfgReady() 会用到）
sandbox.statusOf = () => JSON.parse(sandbox.STZB.getStatus());

// 安卓的 JS 桥：apiAsync 走真 HTTP，getMode 返回站点模式
sandbox.STZB = {
  getMode: () => 'site',
  getStatus: () => JSON.stringify({
    mode: 'site', serverUrl: 'wss://example.invalid', token: TOKEN,
    siteUser: '', total: 0, running: false, alive: false, requested: false,
  }),
  serverBase: () => BASE,
  apiAsync: (method, p, params, body, timeout, cbId) => {
    const url = new URL(BASE + (p.startsWith('/') ? p : '/' + p));
    if (params) {
      let o = {};
      try { o = JSON.parse(params); } catch (e) { }
      for (const k in o) {
        const v = o[k];
        if (v === null || v === undefined || v === '') continue;
        url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
      }
    }
    const m = String(method).toUpperCase();
    fetch(url, {
      method: m,
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36',
        'Authorization': 'Bearer ' + TOKEN,
      },
      body: (m === 'GET' || m === 'HEAD') ? undefined : (body || '{}'),
    }).then(async (r) => {
      const txt = await r.text();
      let parsed;
      try { parsed = JSON.parse(txt); } catch (e) { parsed = txt; }
      const out = { ok: r.ok, status: r.status, data: parsed };
      if (!r.ok) out.error = (parsed && (parsed.error || parsed.message)) || ('HTTP ' + r.status);
      sandbox.window.__apiCb(cbId, JSON.stringify(out));
    }).catch((e) => {
      sandbox.window.__apiCb(cbId, JSON.stringify({ ok: false, status: 0, error: e.message }));
    });
  },
};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ASSETS, 'js', 'core.js'), 'utf8'), sandbox, { filename: 'core.js' });

/* ---------------- 跑检查 ---------------- */

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

(async function main() {
  console.log('站点：' + BASE);
  console.log('令牌：' + TOKEN.slice(0, 10) + '…\n');

  console.log('[1] 模式判定');
  ok('appMode() === "site"', sandbox.appMode() === 'site', sandbox.appMode());
  ok('cfgReady() 为真（地址 + 令牌齐了）', sandbox.cfgReady() === true);

  console.log('\n[2] 健康检查（免鉴权）');
  const health = await sandbox.apiAsync('GET', '/api/health', null, null, 15);
  ok('/api/health 正常', health && health.ok === true, JSON.stringify(health).slice(0, 120));

  console.log('\n[3] 登录身份 / 同盟');
  const me = await sandbox.pGet('/auth/me');
  const u = (me && me.user) || {};
  ok('拿到登录用户', !!u.username, JSON.stringify(u).slice(0, 120));
  ok('拿到所属同盟', !!(me && me.alliance && me.alliance.name),
    me && me.alliance ? me.alliance.name : 'null');
  ok('拿到会员等级', !!(me && (me.memberLabel || me.memberLevel)),
    'label=' + (me && me.memberLabel) + ' level=' + (me && me.memberLevel));

  console.log('\n[4] 战报（安卓端战报页/概览的数据源）');
  const br = await sandbox.gGet('/game/battleReport/other/new', { page: 0, size: 10 }, 40);
  const rows = (br && br.content) || [];
  ok('拿到战报行', rows.length > 0, 'rows=' + rows.length);
  if (rows.length) {
    const r = rows[0];
    // 接口行主键叫 id，app.html 的 krBattleRow 会把它映射成 battleId
    ok('有 id（映射成 battleId）', r.id != null, 'id=' + r.id);
    ok('有攻守双方', !!r.attackName && !!r.defendName, r.attackName + ' → ' + r.defendName);
    ok('有双方兵力', r.attackHp != null && r.defendHp != null,
      'atkHp=' + r.attackHp + ' defHp=' + r.defendHp);
    ok('有时间', !!r.timeStr, r.timeStr);
    ok('有逐将阵容（attackHeroInfo）', Array.isArray(r.attackHeroInfo) && r.attackHeroInfo.length > 0,
      'len=' + (r.attackHeroInfo || []).length);
    ok('snake_case 已转 camelCase', r.attackUnionName !== undefined || r.timeStr !== undefined,
      Object.keys(r).slice(0, 8).join(','));
    // 复刻 app.html 的 krBattleRow：安卓端所有原生页都吃这个形状
    const mapped = {
      battleId: r.id,
      attackName: r.attackName, defendName: r.defendName,
      attackUnionName: r.attackUnionName, defendUnionName: r.defendUnionName,
      result: r.result, resultStr: r.resultStr,
      timeStr: r.timeStr, widName: r.widName,
      x: r.xCoord, y: r.yCoord,
      attackHp: r.attackHp, attackNow: r.attackNow,
      defendHp: r.defendHp, defendNow: r.defendNow,
      isCity: r.isCity, isAi: r.isAi, firstOccupy: r.firstOccupy,
      attackHeroInfo: r.attackHeroInfo, defendHeroInfo: r.defendHeroInfo,
      mvpSvpPos: r.mvpSvpPos, allExp: r.allExp,
    };
    const need = ['battleId', 'attackName', 'defendName', 'result', 'timeStr',
      'attackHp', 'attackNow', 'defendHp', 'defendNow'];
    const lack = need.filter((k) => mapped[k] === undefined || mapped[k] === null);
    ok('映射后安卓端要的字段齐全', lack.length === 0, '缺：' + lack.join(','));
    ok('映射后坐标可用', mapped.x !== undefined && mapped.y !== undefined,
      'x=' + mapped.x + ' y=' + mapped.y);
  }

  console.log('\n[5] 同盟成员（安卓端成员页的数据源）');
  const days = await sandbox.gGet('/game/teamUser/data');
  ok('拿到日期列表', Array.isArray(days) && days.length > 0, 'days=' + (days || []).length);
  if (Array.isArray(days) && days.length) {
    const newest = days[0] && (days[0].data || days[0].date);
    const us = await sandbox.gGet('/game/teamUser', { date: newest }, 40);
    ok('拿到成员名单', Array.isArray(us) && us.length > 0, 'users=' + (us || []).length);
  }

  console.log('\n[6] 图鉴（推演页 /api/sim/meta）');
  const meta = await sandbox.simGet('/meta', null, 60);
  ok('拿到武将表', !!(meta && meta.heroes && meta.heroes.length), 'heroes=' + ((meta && meta.heroes) || []).length);
  ok('拿到战法表', !!(meta && meta.tactics && meta.tactics.length), 'tactics=' + ((meta && meta.tactics) || []).length);

  console.log('\n[7] 同盟列表');
  const al = await sandbox.pGet('/alliances');
  const alArr = Array.isArray(al) ? al : (al && al.items) || [];
  ok('拿到同盟列表', alArr.length > 0, 'alliances=' + alArr.length);

  console.log('\n[8] 本地内核不得被误用（站点模式下必须走 HTTP）');
  let localCalled = 0;
  sandbox.window.__localApi = function () { localCalled++; return Promise.resolve({ status: 200, body: {} }); };
  await sandbox.apiAsync('GET', '/api/health', null, null, 15);
  ok('站点模式下没有调用本地内核', localCalled === 0, 'localCalled=' + localCalled);

  console.log('\n────────────────────────────');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('自测异常：', e && e.stack || e);
  process.exit(1);
});
