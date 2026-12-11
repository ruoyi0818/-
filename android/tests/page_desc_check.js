#!/usr/bin/env node
/* -*- coding: utf-8 -*-
 * 安卓端页面说明条巡检：逐个视图 setView，确认 #view 顶部有 .pagehead，
 * 且标题与说明都非空。
 *
 * 用法：node android-client/tests/page_desc_check.js [base] [token]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require(path.join(__dirname, '..', '..', 'tools', 'node_modules', 'jsdom'));

const ROOT = path.join(__dirname, '..', 'app', 'src', 'main', 'assets');
const BASE = process.argv[2] || 'http://127.0.0.1:3100';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function readToken() {
  if (process.argv[3]) return process.argv[3];
  try {
    const os = require('os');
    const p = path.join(process.env.LOCALAPPDATA || os.homedir(), 'StzbAssistant', 'session.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).token || '';
  } catch (e) { return ''; }
}
const TOKEN = readToken();

const VIEWS = ['overview', 'battle', 'war', 'attend', 'member', 'march', 'baowu',
  'analysis', 'sim', 'compare', 'codex', 'teams', 'sandbox', 'command',
  'logiceditor', 'mystats', 'dashboard', 'tasks', 'alliance', 'data',
  'forum', 'feedback', 'subscribe', 'capture', 'battlefield', 'service',
  'all', 'search', 'logs', 'settings'];

let pass = 0, fail = 0;
function ok(name, good, extra) {
  if (good) { pass++; console.log('  ✔ ' + name + (extra ? '  (' + extra + ')' : '')); }
  else { fail++; console.log('  ✘ ' + name + (extra ? '  (' + extra + ')' : '')); }
}

(async function () {
  console.log('═══ 安卓端页面说明巡检 ═══');
  console.log('后端: ' + BASE + '\n');

  const html = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  const vc = new VirtualConsole();
  const jsErrors = [];
  vc.on('jsdomError', e => jsErrors.push(String(e.message || e)));

  const dom = new JSDOM(html.replace(/<script src="local\/brain\.js"><\/script>/, ''), {
    runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc, url: 'http://localhost/',
  });
  const win = dom.window;
  win.fetch = global.fetch;

  win.STZB = {
    apiAsync(method, p, params, body, timeoutSec, cbId) {
      const q = params ? JSON.parse(params) : null;
      const qs = q ? '?' + Object.keys(q)
        .filter(k => q[k] !== '' && q[k] != null)
        .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&') : '';
      return fetch(BASE + p + qs, {
        method,
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN },
        body: body || undefined,
      }).then(async r => {
        const t = await r.text();
        let d = null; try { d = JSON.parse(t); } catch (e) { d = { error: t.slice(0, 200) }; }
        win.__apiCb(cbId, JSON.stringify({ ok: r.ok, status: r.status, data: d }));
      }).catch(e => {
        win.__apiCb(cbId, JSON.stringify({ ok: false, status: 0, error: String(e.message || e) }));
      });
    },
    serverBase: () => BASE,
    getMode: () => 'site',
    getStatus: () => JSON.stringify({ running: false, alive: false, requested: false, total: 0, serverUrl: BASE, token: TOKEN, mode: 'site' }),
    getStats: () => '{}',
    getMessages: () => '[]',
    getAll: () => '[]',
    search: () => '[]',
    getLogs: () => '[]',
    pullPending: () => '[]',
    markDone: () => '{}',
  };

  for (const f of ['js/core.js', 'js/simpages.js', 'js/pages.js', 'js/command.js']) {
    const s = win.document.createElement('script');
    s.textContent = fs.readFileSync(path.join(ROOT, f), 'utf8');
    win.document.body.appendChild(s);
  }

  await new Promise(r => setTimeout(r, 2500));

  console.log('【一】每个视图都有说明条】');
  // 说明条只在「功能详情页」出现（主页/工具页不该挂一条），所以走 openTool 进详情
  for (const v of VIEWS) {
    try { win.openTool(v); } catch (e) { /* 渲染错误不影响说明条检查 */ }
    await new Promise(r => setTimeout(r, 120));
    const h = win.document.querySelector('#pageHead .pagehead');
    const title = h ? (h.querySelector('h2') || {}).textContent : '';
    const desc = h ? (h.querySelector('p') || {}).textContent : '';
    ok(v, !!(title && desc && desc.length >= 6),
      title ? (title + ' · ' + String(desc).slice(0, 28)) : '缺少说明条');
  }
  win.goPage('home');
  await new Promise(r => setTimeout(r, 120));
  ok('回到主页后说明条收起', !win.document.querySelector('#pageHead .pagehead'));

  console.log('\n【二】说明条独立于内容区，不被异步渲染覆盖】');
  try { win.openTool('command'); } catch (e) {}
  await new Promise(r => setTimeout(r, 300));
  const box = win.document.getElementById('pageHead');
  const h2 = box && box.querySelector('.pagehead');
  ok('说明条容器存在且有内容', !!(h2 && h2.querySelector('h2')));
  ok('说明条不在 #view 内部（渲染不会冲掉它）',
    !win.document.querySelector('#view .pagehead'));

  console.log('\n【三】无 JS 异常】');
  // jsdom 环境噪声：local/brain.js 被移除导致 appMode 未定义；
  // canvas 上下文在 jsdom 里未实现。这两类与页面说明无关。
  const realErrors = jsErrors.filter(e =>
    !/appMode is not defined/.test(e) &&
    !/HTMLCanvasElement|getContext/.test(e));
  ok('全程无未捕获 JS 错误', realErrors.length === 0, realErrors.slice(0, 2).join(' | '));
  if (jsErrors.length !== realErrors.length) {
    console.log('  （已忽略 ' + (jsErrors.length - realErrors.length) + ' 条 jsdom 环境噪声）');
  }

  console.log('\n────────────────────────────────');
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
