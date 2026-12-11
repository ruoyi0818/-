#!/usr/bin/env node
/* -*- coding: utf-8 -*-
 * 安卓端全视图渲染巡检（jsdom + 真实后端）
 * ---------------------------------------------------------------------------
 * 用 jsdom 加载真正的 app.html（站点模式），逐个视图调用 setView()，
 * 检查：① 有没有 JS 异常 ② 渲染出的 DOM 有没有内容 ③ 有没有「未实现/NaN/undefined」等坏内容。
 *
 * 用法：node android-client/tests/view_render_check.js [base] [token]
 *   base  默认 http://127.0.0.1:3100
 *   token 默认取 %LOCALAPPDATA%/StzbAssistant/session.json
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM, VirtualConsole } = require(path.join(__dirname, '..', '..', 'tools', 'node_modules', 'jsdom'));

const ROOT = path.join(__dirname, '..', 'app', 'src', 'main', 'assets');
const BASE = process.argv[2] || 'http://127.0.0.1:3100';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function readToken() {
  if (process.argv[3]) return process.argv[3];
  const p = path.join(process.env.LOCALAPPDATA || os.homedir(), 'StzbAssistant', 'session.json');
  try { return JSON.parse(fs.readFileSync(p, 'utf8')).token || ''; } catch (e) { return ''; }
}
const TOKEN = readToken();

const VIEWS = [
  ['overview', '概览'], ['battle', '战报查询'], ['war', '攻城战报'], ['attend', '考勤统计'],
  ['member', '同盟成员'], ['march', '行军监控'], ['baowu', '拍卖行宝物'],
  ['sim', '战斗推演'], ['analysis', '战报推演'], ['compare', '英雄对比'], ['codex', '武将图鉴'],
  ['teams', '队伍查询'], ['sandbox', '战场沙盘'], ['dashboard', '数据看板'],
  ['tasks', '同盟任务'], ['alliance', '同盟管理'], ['battlefield', '战场监控'],
  ['data', '数据管理'], ['forum', '论坛'], ['feedback', '反馈'], ['subscribe', '会员订阅'],
  ['capture', '抓包控制'], ['service', '服务环境'],
  ['command', '联合指挥'], ['mystats', '个人数据'], ['logiceditor', '逻辑编辑器'],
  ['road', '铺路管理'],
  ['all', '全部消息'], ['search', '搜索'], ['logs', '运行日志'], ['settings', '设置'],
];

const errors = [];
let pass = 0, fail = 0;
function ok(name, good, extra) {
  if (good) { pass++; console.log('  ✔ ' + name + (extra ? '  (' + extra + ')' : '')); }
  else { fail++; console.log('  ✘ ' + name + (extra ? '  (' + extra + ')' : '')); }
}

(async function () {
  console.log('═══ 安卓端全视图渲染巡检 ═══');
  console.log('后端: ' + BASE + '\n');

  const html = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  // 去掉 brain.js（站点模式不需要本地内核）+ 去掉 setInterval/自动启动
  let patched = html.replace(/<script src="local\/brain\.js"><\/script>/, '');
  patched = patched.replace(/setInterval\(updateStatus,\s*2500\);?/g, '');
  patched = patched.replace(/setView\('overview'\);\s*$/m, '');

  const vc = new VirtualConsole();
  vc.on('jsdomError', e => errors.push('jsdomError: ' + (e.message || e)));
  vc.on('error', (...a) => errors.push('console.error: ' + a.map(String).join(' ').slice(0, 300)));

  const dom = new JSDOM(patched, {
    runScripts: 'dangerously',
    url: 'http://localhost/',
    virtualConsole: vc,
    pretendToBeVisual: true,
    beforeParse(win) {
      // ── 桩：STZB 原生桥 ─────────────────────────────────────────
      win.STZB = {
        apiAsync(method, p, params, body, timeoutSec, cbId) {
          const q = params ? JSON.parse(params) : null;
          const qs = q ? '?' + Object.keys(q).filter(k => q[k] !== '' && q[k] != null)
            .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&') : '';
          const url = BASE + p + qs;
          const opt = {
            method,
            headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
          };
          if (TOKEN) opt.headers['Authorization'] = 'Bearer ' + TOKEN;
          if (body) opt.body = body;
          fetch(url, opt).then(async r => {
            const t = await r.text();
            let d = null; try { d = JSON.parse(t); } catch (e) { d = { error: t.slice(0, 200) }; }
            win.__apiCb(cbId, JSON.stringify({ ok: r.ok, status: r.status, data: d }));
          }).catch(e => {
            win.__apiCb(cbId, JSON.stringify({ ok: false, status: 0, error: String(e.message || e) }));
          });
        },
        serverBase: () => BASE,
        getMode: () => 'site',
        setMode: () => '{"ok":true}',
        getStatus: () => JSON.stringify({ running: false, alive: false, requested: false, total: 1566, serverUrl: BASE, token: TOKEN, mode: 'site', siteUser: 'admin' }),
        getStats: () => JSON.stringify({ battleReportOther: 1566, teamUser: 1719, marchTeam: 51 }),
        getMessages: () => '[]',
        // 给两条本机报文，让「全部消息 / 搜索」页走的是有数据分支
        getAll: () => JSON.stringify([
          { id: 2, ts: Date.now(), raw: JSON.stringify({ type: 'battleReportOther', data: [{ attackName: '巡检队伍A' }] }) },
          { id: 1, ts: Date.now() - 60000, raw: JSON.stringify({ type: 'marchTeam', data: [{ roleName: '巡检队伍B' }] }) },
        ]),
        search: (q) => JSON.stringify([
          { id: 2, ts: Date.now(), raw: JSON.stringify({ type: 'battleReportOther', data: [{ attackName: '巡检队伍A' }] }) },
        ]),
        getLogs: () => '[]',
        startCapture: () => '{"ok":true}',
        stopCapture: () => '{"ok":true}',
        clearLocal: () => '{"ok":true}',
        exportData: () => '{"ok":true}',
        syncNow: () => '{"ok":true}',
        openPortal: () => '{"ok":true}',
        saveFile: () => '{"ok":true}',
        loginSite: () => JSON.stringify({ ok: true, token: TOKEN }),
        logoutSite: () => JSON.stringify({ ok: true }),
        reloadApp: () => '{"ok":true}',
        setConfig: () => '{"ok":true}',
        pullPending: () => '[]',
        markDone: () => '{"ok":true}',
        pickDbFile: () => '{"ok":true}',
        pickImage: () => '{"ok":true}',
        setOrientation: () => '{"ok":true}',
      };
      win.console.error = (...a) => errors.push('console.error: ' + a.map(String).join(' ').slice(0, 300));
      win.addEventListener('error', e => errors.push('window.error: ' + (e.message || e)));
    },
  });

  const win = dom.window;
  const doc = win.document;
  // jsdom 没有 canvas：getContext 返回 null，绘图一抛错就会连带中断该页的事件绑定。
  // 真机有 canvas，这里给个空上下文，让巡检测到绑定逻辑。
  win.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
    get: (t, k) => (k === 'canvas' ? null : () => undefined),
    set: () => true,
  });

  // 手动注入外部脚本（jsdom 不加载 file:// 外链）
  for (const f of ['js/core.js', 'js/simpages.js', 'js/pages.js', 'js/command.js']) {
    const code = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const s = doc.createElement('script');
    s.textContent = code;
    doc.body.appendChild(s);
  }

  await new Promise(r => setTimeout(r, 400));
  console.log('脚本装载完成。STZB 桥: ' + (typeof win.STZB) + '，setView: ' + (typeof win.setView));
  console.log('');

  if (typeof win.setView !== 'function') {
    console.log('✘ setView 未定义，无法巡检');
    process.exit(1);
  }

  /* ── 外壳（新做的：主页 / 工具页 / 详情页 / 专业模式）─────────────
     走的是真实入口 openTool()，不是直接 setView()——顺便验证详情页
     的 body.detail 开关（CSS 靠它才显示 #view）。 */
  console.log('── 外壳 ──');
  errors.length = 0;
  await new Promise(r => setTimeout(r, 300));                 // 等 bootShell 轮询起来
  const homeBox = doc.getElementById('pgHome') || {};
  const homeHtml = homeBox.innerHTML || '';
  ok('默认停在主页', !doc.body.classList.contains('detail') && homeHtml.length > 200,
    'html=' + homeHtml.length);
  ok('主页有概览数字块', ['hmMarch', 'hmReport', 'hmTeams', 'hmLocal']
    .every(id => doc.getElementById(id)));
  ok('主页有专业模式入口', !!doc.getElementById('hmPro'));
  const homeText = homeHtml.replace(/<[^>]+>/g, ' ');
  ok('主页无坏内容', !/undefined|NaN|\[object Object\]|未实现|TODO/.test(homeText));
  errors.slice(0, 4).forEach(e => console.log('      ↳ 外壳错误: ' + String(e).slice(0, 220)));
  errors.length = 0;
  pass += 0;

  const toolsBox = doc.getElementById('pgTools') || {};
  const toolCnt = (toolsBox.querySelectorAll ? toolsBox.querySelectorAll('.tool').length : 0);
  ok('工具页渲染全部入口', toolCnt >= 25, '入口=' + toolCnt);
  ok('工具页有分组', (toolsBox.querySelectorAll ? toolsBox.querySelectorAll('.tgroup').length : 0) >= 4);

  // tab 切换 + 左滑：两条路都要能把 pager 推到工具页（用 transform 判断所在页，
  // PG 是脚本内 let，不挂在 window 上，测试不能直接读）
  const onTools = () => (doc.getElementById('pager').style.transform || '').indexOf('-100%') >= 0;
  win.goPage('tools');
  ok('切页 translateX 生效', onTools());
  win.goPage('home');
  ok('回主页复位', !onTools());
  try {
    const mk = (type, dx, dy) => {
      const e = new win.Event(type, { bubbles: true });
      const pt = { clientX: dx, clientY: dy };
      Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [pt] });
      Object.defineProperty(e, 'changedTouches', { value: [pt] });
      return e;
    };
    const pg = doc.getElementById('pager');
    pg.dispatchEvent(mk('touchstart', 300, 200));
    pg.dispatchEvent(mk('touchend', 180, 205));               // 左滑 120px
    ok('左滑进工具页', onTools());
    pg.dispatchEvent(mk('touchstart', 180, 200));
    pg.dispatchEvent(mk('touchend', 300, 205));               // 右滑回主页
    ok('右滑回主页', !onTools());
    pg.dispatchEvent(mk('touchstart', 300, 200));
    pg.dispatchEvent(mk('touchend', 270, 400));               // 纯下滑不该切页
    ok('纵向滚动不误触切页', !onTools());
  } catch (e) { ok('手势切页', false, String(e.message || e)); }

  // 专业模式：横屏 HUD + 原生方向调用
  const orient = [];
  win.STZB.setOrientation = (m) => { orient.push(m); return '{"ok":true}'; };
  win.setPro(true);
  await new Promise(r => setTimeout(r, 900));
  ok('专业模式切换', doc.body.classList.contains('pro'));
  ok('专业模式请求横屏', orient[0] === 'landscape', '调用=' + orient.join(','));
  ok('HUD 左右两栏', !!doc.getElementById('proMarch') && !!doc.getElementById('proKpi'));
  const proHtml = (doc.getElementById('pro') || {}).innerHTML || '';
  ok('HUD 无坏内容', !/undefined|NaN|\[object Object\]|未实现/.test(proHtml.replace(/<[^>]+>/g, ' ')),
    'html=' + proHtml.length);
  win.setPro(false);
  ok('退出专业模式回主页', !doc.body.classList.contains('pro') && !onTools());
  ok('退出时请求竖屏', orient[orient.length - 1] === 'portrait');

  console.log('\n── 30 个功能详情页 ──');
  for (const [v, cn] of VIEWS) {
    const before = errors.length;
    errors.length = 0;
    let html2 = '', threw = '';
    try {
      win.openTool(v);
      await new Promise(r => setTimeout(r, 900));   // 等接口回来
      html2 = (doc.getElementById('view') || {}).innerHTML || '';
    } catch (e) { threw = String(e.message || e); }
    const newErr = errors.slice();
    const text = html2.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const bad = /undefined|NaN|\[object Object\]|未实现|TODO|加载失败/i.test(text);
    const detail = doc.body.classList.contains('detail');
    const okRender = !threw && html2.length > 80 && !bad && detail;
    console.log((okRender ? '✔ ' : '✘ ') + v.padEnd(11) + cn.padEnd(8) +
      '  html=' + String(html2.length).padStart(6) + '  文本=' + String(text.length).padStart(5) +
      (threw ? '  抛错=' + threw.slice(0, 80) : '') +
      (newErr.length ? '  错误=' + newErr.length : '') +
      (bad ? '  坏内容!' : '') + (detail ? '' : '  未进详情'));
    if (!okRender) {
      fail++;
      if (threw) console.log('      ↳ ' + threw.slice(0, 200));
      newErr.slice(0, 3).forEach(e => console.log('      ↳ ' + String(e).slice(0, 200)));
      if (bad) {
        const m = text.match(/.{0,50}(undefined|NaN|\[object Object\]|未实现|TODO|加载失败).{0,50}/i);
        if (m) console.log('      ↳ 坏内容: …' + m[0] + '…');
      }
      console.log('      ↳ 片段: ' + text.slice(0, 180));
    } else pass++;
    // 通过但有 console 错误也要说出来，别把真问题咽掉
    if (okRender && newErr.length) newErr.slice(0, 2).forEach(e => console.log('      ↳ 提示: ' + String(e).slice(0, 180)));
  }

  console.log('\n── 铺路表单：重渲染与取消选图 ──');
  {
    win.openTool('road');
    await new Promise(r => setTimeout(r, 700));
    const set = (id, v) => {
      const el = doc.getElementById(id); if (!el) return false;
      el.value = v; el.dispatchEvent(new win.Event('input', { bubbles: true })); return true;
    };
    ok('三个输入框可填', set('rdGrids', '12') && set('rdFrom', '100,200') && set('rdTo', '150,260'));
    doc.getElementById('rdShot').click();                       // 注册 __roadShotCb
    if (typeof win.__roadShotCb === 'function') win.__roadShotCb('data:image/jpeg;base64,AAAA', '游戏截图.jpg');
    win.renderRoad();                                           // 模拟提交成功后的整页重建
    const g = doc.getElementById('rdGrids'), fr = doc.getElementById('rdFrom'), to = doc.getElementById('rdTo');
    ok('重渲染后格数还在', !!g && g.value === '12');
    ok('重渲染后起点还在', !!fr && fr.value === '100,200');
    ok('重渲染后终点还在', !!to && to.value === '150,260');
    ok('重渲染后预览还在', !!g && (doc.getElementById('rdPrev') || {}).style.display === 'block');
    if (typeof win.__roadShotCb === 'function') win.__roadShotCb('', '');   // 取消选择
    ok('取消选图不丢已挑的图', /base64/.test((doc.getElementById('rdPrev') || {}).src || ''));
    win.goPage('home');
  }

  console.log('\n── 考勤：任务选择 + 时间范围（对齐网页端）──');
  {
    win.openTool('attend');
    await new Promise(r => setTimeout(r, 2500));
    const ids = ['atTask', 'atPlace', 'atFrom', 'atTo', 'atGroup', 'atRun', 'atToday', 'atAll', 'atResult'];
    const miss = ids.filter(i => !doc.getElementById(i));
    ok('考勤表单控件齐全', miss.length === 0, miss.length ? '缺 ' + miss.join(',') : '');
    const sel = doc.getElementById('atTask');
    ok('任务下拉存在', !!sel && sel.tagName === 'SELECT');
    ok('任务下拉有同盟任务', !!sel && sel.options.length >= 2, '选项=' + (sel ? sel.options.length : 0));
    const time = doc.getElementById('atFrom');
    ok('起止时间是日期时间控件', !!time && time.type === 'datetime-local');
    // 选任务 → 自动回填地点和开始时间
    if (sel && sel.options.length > 1) {
      const opt = sel.options[1];
      sel.value = opt.value;
      sel.dispatchEvent(new win.Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 1200));
      const pl = doc.getElementById('atPlace');
      ok('选任务回填地点', !!pl && pl.value.length > 0, '地点=' + (pl ? pl.value : ''));
      ok('选任务回填开始时间', /2026/.test((doc.getElementById('atFrom') || {}).value || ''),
        '开始=' + (doc.getElementById('atFrom') || {}).value);
    } else ok('选任务回填地点', false, '没有可选任务');
    // 只看今天：起止时间应被写成同一天
    doc.getElementById('atToday').click();
    await new Promise(r => setTimeout(r, 300));
    const f = (doc.getElementById('atFrom') || {}).value || '', t2 = (doc.getElementById('atTo') || {}).value || '';
    ok('只看今天设置起止时间', f.slice(0, 10) === t2.slice(0, 10) && /^\d{4}-\d{2}-\d{2}T/.test(f), f + ' → ' + t2);
    await new Promise(r => setTimeout(r, 1200));
    const res = (doc.getElementById('atResult') || {}).innerHTML || '';
    ok('考勤结果区渲染', res.length > 100, 'html=' + res.length);
    ok('考勤结果无坏内容', !/undefined|NaN|\[object Object\]|未实现/.test(res.replace(/<[^>]+>/g, ' ')));
    ok('结果显示时间范围', /时间/.test(res));
    // 全部时间：清空起止
    doc.getElementById('atAll').click();
    await new Promise(r => setTimeout(r, 200));
    ok('全部时间清空起止', (doc.getElementById('atFrom') || {}).value === '' && (doc.getElementById('atTo') || {}).value === '');
    win.goPage('home');
  }

  console.log('\n── 沙盘：同盟名来自战报候选 ──');
  {
    win.openTool('sandbox');
    win.openTool('sandbox');
    await new Promise(r => setTimeout(r, 2500));
    const sel = doc.getElementById('sbPick');
    ok('有同盟候选下拉', !!sel, sel ? '' : '（仍为手填）');
    if (sel) {
      const opts = [...sel.options].map(o => o.value);
      ok('候选来自战报且非空', opts.length >= 2, '选项=' + opts.length);
      ok('候选不含空名/null', opts.every(v => v && v !== 'null' && v !== 'undefined'));
      ok('保留手动填写兜底', opts.indexOf('__manual') >= 0);
      // 切到手填：输入框必须出现
      sel.value = '__manual';
      sel.dispatchEvent(new win.Event('change', { bubbles: true }));
      ok('切手动时显示输入框', (doc.getElementById('sbName') || {}).hidden === false);
      // 切回候选：输入框收起，加入用的是选中名
      sel.value = opts[0];
      sel.dispatchEvent(new win.Event('change', { bubbles: true }));
      ok('选候选时收起输入框', (doc.getElementById('sbName') || {}).hidden === true);
      const txt = sel.options[[...sel.options].findIndex(o => o.value === opts[0])].textContent;
      ok('候选带战报统计', /[0-9]/.test(txt), txt);
      // 端到端：选中候选 → 加入沙盘 → 出现在参战同盟里（全程不碰键盘）
      const pickName = opts[0];
      sel.value = pickName;
      sel.dispatchEvent(new win.Event('change', { bubbles: true }));
      doc.getElementById('sbAdd').click();
      await new Promise(r => setTimeout(r, 2500));
      const listTxt = ((doc.querySelector('.subt') || {}).parentNode || {}).textContent || '';
      const body = (doc.getElementById('view') || {}).innerHTML || '';
      ok('选候选即可加入（无需手输）', body.indexOf(pickName) >= 0, '同盟=' + pickName);
      ok('加入后该候选从下拉移除',
        [...((doc.getElementById('sbPick') || { options: [] }).options)].every(o => o.value !== pickName));
      // 收尾：用接口删掉这条测试同盟（jsdom 的 confirm 恒为 false，点删除按钮没用），别污染沙箱
      const cleanupAid = await win.ensureAid();
      const after = await fetch(BASE + '/api/platform/sandbox?allianceId=' + cleanupAid,
        { headers: { Authorization: 'Bearer ' + TOKEN } }).then(r => r.json()).catch(() => null);
      const row = after && (after.allies || []).find(a => a.name === pickName);
      if (row) {
        await fetch(BASE + '/api/platform/sandbox/allies/' + row.id,
          { method: 'DELETE', headers: { Authorization: 'Bearer ' + TOKEN } }).catch(() => {});
      }
    }
    win.goPage('home');
  }

  console.log('\n────────────────────────────────');
  console.log('安卓端巡检：通过 ' + pass + ' / ' + (pass + fail));
  dom.window.close();
  process.exit(fail ? 1 : 0);
})();
