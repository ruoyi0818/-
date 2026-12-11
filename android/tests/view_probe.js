#!/usr/bin/env node
/* -*- coding: utf-8 -*-
 * 安卓端单视图深查（调试用）：node android-client/tests/view_probe.js <view> [base]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require(path.join(__dirname, '..', '..', 'tools', 'node_modules', 'jsdom'));

const ROOT = path.join(__dirname, '..', 'app', 'src', 'main', 'assets');
const VIEWS = (process.argv[2] || 'sandbox').split(',');
const BASE = process.argv[3] || 'http://127.0.0.1:3100';
const TOKEN = fs.readFileSync(path.join(__dirname, '..', '..', 'sandbox_token.txt'), 'utf8').trim();
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0';

const errs = [];
const vc = new VirtualConsole();
vc.on('jsdomError', e => errs.push('jsdomError: ' + (e.message || e)));

const html = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8')
  .replace(/<script src="local\/brain\.js"><\/script>/, '');

const dom = new JSDOM(html, {
  runScripts: 'dangerously', url: 'http://localhost/', virtualConsole: vc, pretendToBeVisual: true,
  beforeParse(win) {
    win.STZB = {
      apiAsync(m, p, pa, bo, ts, cb) {
        const q = pa ? JSON.parse(pa) : null;
        const qs = q ? '?' + Object.keys(q).filter(k => q[k] !== '' && q[k] != null)
          .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(q[k])).join('&') : '';
        const o = { method: m, headers: { 'User-Agent': UA, 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN } };
        if (bo) o.body = bo;
        fetch(BASE + p + qs, o).then(async r => {
          const t = await r.text(); let d = null;
          try { d = JSON.parse(t); } catch (e) { d = { error: t.slice(0, 200) }; }
          win.__apiCb(cb, JSON.stringify({ ok: r.ok, status: r.status, data: d }));
        }).catch(e => win.__apiCb(cb, JSON.stringify({ ok: false, status: 0, error: String(e.message) })));
      },
      serverBase: () => BASE, getMode: () => 'site',
      getStatus: () => JSON.stringify({ running: false, alive: false, total: 1566, serverUrl: BASE, token: TOKEN, mode: 'site' }),
      getStats: () => JSON.stringify({}), getMessages: () => '[]', getAll: () => '[]',
      search: () => '[]', getLogs: () => '[]',
    };
    win.addEventListener('error', e => errs.push('win.err: ' + (e.message || e)));
  },
});
const win = dom.window, doc = win.document;
for (const f of ['js/core.js', 'js/simpages.js', 'js/pages.js']) {
  const s = doc.createElement('script');
  s.textContent = fs.readFileSync(path.join(ROOT, f), 'utf8');
  doc.body.appendChild(s);
}
(async () => {
  await new Promise(r => setTimeout(r, 400));
  for (const v of VIEWS) {
    errs.length = 0;
    win.setView(v);
    await new Promise(r => setTimeout(r, 1800));
    const h = doc.getElementById('view').innerHTML;
    const t = h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    console.log('=== ' + v + '  errs=' + errs.length + '  html=' + h.length + ' ===');
    console.log(t.slice(0, 500));
    errs.slice(0, 5).forEach(e => console.log('  ERR: ' + String(e).slice(0, 300)));
    console.log('');
  }
  process.exit(0);
})();
