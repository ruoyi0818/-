/* =========================================================================
   battle-tools.js —— 安卓端战报增强
   网页端战报卡有的三件事，手机端补齐并真实生效：
     ① 单条导出 .txt   ② 生成分享长图 PNG（Canvas）
     ③ 一键回灌战斗模拟器（postMessage stzb-import-team）
   另外给武将行补红度、兵力条与属性（只读展示）。
   ========================================================================= */

function btGet(id) {
  return (window.__BT && window.__BT[id]) || null;
}

function btHeroLine(h) {
  var name = String(h.name || '').split('|')[0];
  var tac = [1, 2, 3].map(function (i) {
    var n = h['skill' + i + 'Name'], lv = h['skill' + i + 'Lv'];
    return n ? (String(n).split('|')[0] + (lv ? '(' + lv + ')' : '')) : '';
  }).filter(Boolean).join(' / ');
  return name + ' Lv' + (h.level || 1) + (h.troopName ? '·' + h.troopName : '') +
    ' 兵' + fmtN(h.fullSoldier || h.curSoldier) + (tac ? ' | ' + tac : '') +
    (h.gearName ? ' | ' + String(h.gearName).split('|')[0] + '+' + (h.gearLevel || 0) : '');
}

function btText(b) {
  var L = [];
  L.push('【战报】' + fmt(b.attackName) + ' → ' + fmt(b.defendName));
  L.push('结果：' + (b.resultStr || '') + '　时间：' + fmt(b.timeStr) + '　地点：' + fmt(b.widName));
  L.push('兵力：攻 ' + fmtN(b.attackHp) + ' / 守 ' + fmtN(b.defendHp));
  L.push('');
  L.push('攻方阵容：');
  (b.attackHeroInfo || []).forEach(function (h) { L.push('  ' + btHeroLine(h)); });
  L.push('守方阵容：');
  (b.defendHeroInfo || []).forEach(function (h) { L.push('  ' + btHeroLine(h)); });
  L.push('');
  L.push('导出时间：' + new Date().toLocaleString('zh-CN') + '　战报ID：' + (b.battleId || b.id || ''));
  return L.join('\n');
}

function btExportTxt(id) {
  var b = btGet(id); if (!b) return;
  var txt = btText(b);
  var name = '战报_' + String(b.attackName || '攻').replace(/[\\/:*?"<>|]/g, '_') + '_' +
    String(b.timeStr || '').replace(/[^\d]/g, '').slice(0, 12) + '.txt';
  try {
    var b64 = btoa(unescape(encodeURIComponent(txt)));
    var path = (typeof STZB !== 'undefined' && STZB.saveFile) ? STZB.saveFile(b64, name) : '';
    if (path) { toast('已导出到 ' + path); return; }
  } catch (e) {}
  try {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    toast('已导出战报');
  } catch (e2) { toast('导出失败：' + (e2.message || e2)); }
}

function btPoster(id) {
  var b = btGet(id); if (!b) return;
  var W = 720, H = 1020;
  var cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  var g = cv.getContext('2d');
  g.fillStyle = '#0f1115'; g.fillRect(0, 0, W, H);
  var grd = g.createLinearGradient(0, 0, W, 260);
  grd.addColorStop(0, '#1b2430'); grd.addColorStop(1, '#0f1115');
  g.fillStyle = grd; g.fillRect(0, 0, W, 260);

  g.fillStyle = '#e8eef5'; g.font = 'bold 30px sans-serif';
  g.fillText('战报复盘', 36, 60);
  g.font = '20px sans-serif'; g.fillStyle = '#9fb0c0';
  g.fillText(fmt(b.timeStr) + ' · ' + fmt(b.widName), 36, 96);

  g.font = 'bold 26px sans-serif'; g.fillStyle = '#ff7a6b';
  g.fillText(fmt(b.attackName), 36, 150);
  g.fillStyle = '#9fb0c0'; g.font = '22px sans-serif';
  g.fillText('VS', 300, 150);
  g.fillStyle = '#63d2a4'; g.font = 'bold 26px sans-serif';
  g.fillText(fmt(b.defendName), 360, 150);

  g.font = '22px sans-serif'; g.fillStyle = '#e8eef5';
  g.fillText((b.resultStr || '') + ' · 攻 ' + fmtN(b.attackHp) + ' / 守 ' + fmtN(b.defendHp), 36, 200);

  function drawTeam(list, title, y, color) {
    g.font = 'bold 22px sans-serif'; g.fillStyle = color;
    g.fillText(title, 36, y); y += 34;
    (list || []).forEach(function (h) {
      var name = String(h.name || '').split('|')[0];
      g.fillStyle = '#e8eef5'; g.font = 'bold 21px sans-serif';
      g.fillText((h.posName || '') + ' ' + name + '  Lv' + (h.level || 1), 44, y);
      g.fillStyle = '#9fb0c0'; g.font = '18px sans-serif';
      var tac = [1, 2, 3].map(function (i) { return h['skill' + i + 'Name'] ? String(h['skill' + i + 'Name']).split('|')[0] : ''; }).filter(Boolean).join(' / ');
      g.fillText((h.troopName ? h.troopName + ' · ' : '') + '兵 ' + fmtN(h.fullSoldier), 44, y + 24);
      if (tac) g.fillText(tac.slice(0, 34), 44, y + 46);
      y += 78;
    });
    return y + 10;
  }
  var y = drawTeam(b.attackHeroInfo, '攻方阵容', 260, '#ff7a6b');
  y = drawTeam(b.defendHeroInfo, '守方阵容', y, '#63d2a4');

  g.fillStyle = '#6b7c8f'; g.font = '16px sans-serif';
  g.fillText('由 App 生成 · ' + new Date().toLocaleDateString('zh-CN'), 36, H - 28);

  var url = '';
  try { url = cv.toDataURL('image/png'); } catch (e) { toast('生成图片失败'); return; }
  var b64 = url.split(',')[1] || '';
  var name = '战报图_' + new Date().toISOString().slice(0, 10) + '_' + Math.floor(Math.random() * 900 + 100) + '.png';
  try {
    var path = (typeof STZB !== 'undefined' && STZB.saveFile) ? STZB.saveFile(b64, name) : '';
    if (path) { toast('分享图已保存到 ' + path); return; }
  } catch (e2) {}
  try {
    var a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); toast('分享图已保存');
  } catch (e3) { toast('保存失败：' + (e3.message || e3)); }
}

function btImportSim(id) {
  var b = btGet(id); if (!b) return;
  function rows(list) {
    return (list || []).map(function (h) {
      return {
        name: h.name, id: Number(h.id) || 0, level: h.level, a1: h.a1, posName: h.posName,
        fullSoldier: h.fullSoldier, curSoldier: h.curSoldier, siSoldier: h.siSoldier,
        troopName: h.troopName, troopSystem: h.troopSystem,
        skill1Name: h.skill1Name, skill1Lv: h.skill1Lv, skill1Id: h.skill1Id,
        skill2Name: h.skill2Name, skill2Lv: h.skill2Lv, skill2Id: h.skill2Id,
        skill3Name: h.skill3Name, skill3Lv: h.skill3Lv, skill3Id: h.skill3Id,
        gearName: h.gearName, gearLevel: h.gearLevel, attr: h.attr, attrName: h.attrName,
        attrs: h.attrs || null
      };
    });
  }
  var payload = {
    token: 'bt-' + Date.now(),
    teams: {
      A: { name: b.attackName || '攻方', heroes: rows(b.attackHeroInfo) },
      B: { name: b.defendName || '守方', heroes: rows(b.defendHeroInfo) }
    }
  };
  setView('sim');
  var tries = 0;
  (function send() {
    var f = document.getElementById('simEmbedFrame');
    if (f && f.contentWindow) {
      try { f.contentWindow.postMessage({ type: 'stzb-import-team', payload: payload }, '*'); } catch (e) {}
    }
    if (tries++ < 12) setTimeout(send, 500);
  })();
  toast('正在把双方阵容导入模拟器…');
}

/* 事件委托：所有战报页（本机/站点）共用 */
document.addEventListener('click', function (ev) {
  var el = ev.target && ev.target.closest ? ev.target.closest('[data-bt]') : null;
  if (!el) return;
  ev.stopPropagation();
  var id = el.getAttribute('data-btid');
  var act = el.getAttribute('data-bt');
  if (act === 'export') btExportTxt(id);
  else if (act === 'poster') btPoster(id);
  else if (act === 'imp') btImportSim(id);
  else if (act === 'copy') {
    var b = btGet(id); if (!b) return;
    var txt = btText(b);
    try {
      var ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove(); toast('战报文本已复制');
    } catch (e) { toast('复制失败'); }
  }
}, true);
