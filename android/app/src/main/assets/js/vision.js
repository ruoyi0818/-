/* =========================================================================
 * ALLIANCE OPS · 安卓端内置 OCR 与图像识别引擎  v1.5
 * -------------------------------------------------------------------------
 * 文字识别：window.STZB.ocrRecognize(dataUrl) → 原生 ML Kit 中文 bundled 模型，
 *           输出与 PC 独立识别服务 /api/vision/ocr 同形状的
 *           {ok,width,height,boxes:[{text,score,x,y,w,h}]}。
 * 图像识别：在原图像素上做颜色标注 + 版式还原 + 结构化页面解析，
 *           输出与数据端 game_ocr.parse_page() 同形状的 page 结论。
 *
 * 这一层完全跑在客户端里：不依赖 PC 上的 127.0.0.1:8123、不联网、不上传图片。
 * 若设备装了独立识别服务（局域网可达），也可通过 Vision.setRemote(base) 切换，
 * 接口形状保持一致，便于后续把高精度引擎接进来。
 * ========================================================================= */
(function () {
  'use strict';

  var S = { dataUrl: '', name: '', remote: '' };
  var CAPS = ['ocr', 'colors', 'layout', 'structure'];

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  }); }
  function say(txt) { var el = $('visionOut'); if (el) el.textContent = txt; }
  function status(html) { var el = $('visionStatus'); if (el) el.innerHTML = html; }
  function hasNative() {
    return typeof window.STZB !== 'undefined' && typeof window.STZB.ocrRecognize === 'function';
  }

  /* ---------------- 文字识别 ---------------- */
  function ocrSync(dataUrl) {
    if (S.remote) throw new Error('远程识别请用 Vision.ocr() 异步接口');
    if (!hasNative()) throw new Error('客户端未内置识别引擎，请升级到 1.5.0 及以上');
    var r = JSON.parse(window.STZB.ocrRecognize(dataUrl));
    if (!r.ok) throw new Error(r.error || '识别失败');
    return r;
  }

  function ocr(dataUrl) {
    if (!S.remote) return Promise.resolve(ocrSync(dataUrl));
    return fetch(S.remote + '/api/vision/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: dataUrl })
    }).then(function (r) { return r.json(); });
  }

  /* ---------------- 图像像素：颜色标注 ---------------- */
  function boxColor(data, W, H, b) {
    var x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
    var x1 = Math.min(W, Math.ceil(x0 + (b.w || 1))), y1 = Math.min(H, Math.ceil(y0 + (b.h || 1)));
    if (x1 - x0 < 3 || y1 - y0 < 3) return 'other';
    var acc = [0, 0, 0], n = 0;
    for (var y = y0; y < y1; y += 1) {
      for (var x = x0; x < x1; x += 1) {
        var i = (y * W + x) * 4;
        var r = data[i], g = data[i + 1], bl = data[i + 2];
        var mx = Math.max(r, g, bl), mn = Math.min(r, g, bl);
        if (mx - mn < 45) continue;       // 灰白底和描边不算
        acc[0] += r; acc[1] += g; acc[2] += bl; n += 1;
      }
    }
    if (n < Math.max(6, (x1 - x0) * (y1 - y0) * 0.002)) return 'other';
    var R = acc[0] / n, G = acc[1] / n, B = acc[2] / n;
    if (R - Math.max(G, B) > 28) return 'red';
    if (G - Math.max(R, B) > 18) return 'green';
    if (B - Math.max(R, G) > 18) return 'blue';
    if (R > 150 && G > 110 && B < 90) return 'gold';
    return 'other';
  }

  function tagColors(ctx, W, H, boxes) {
    var data;
    try { data = ctx.getImageData(0, 0, W, H).data; } catch (e) { data = null; }
    boxes.forEach(function (b) { b.color = data ? boxColor(data, W, H, b) : 'other'; });
    return boxes;
  }

  /* ---------------- 版式还原 ---------------- */
  function readLines(boxes) {
    var sorted = boxes.slice().sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
    var out = [];
    sorted.forEach(function (b) {
      var line = null;
      for (var i = out.length - 1; i >= 0; i -= 1) {
        if (Math.abs(out[i].y - b.y) <= 16) { line = out[i]; break; }
      }
      if (!line) {
        line = { x: b.x, y: b.y, w: b.w, h: b.h, color: b.color || 'other', text: b.text };
        out.push(line);
      } else {
        line.text += '  ' + b.text;
        line.w = Math.max(line.w, (b.x + (b.w || 0)) - line.x);
        if (line.color === 'other' && b.color && b.color !== 'other') line.color = b.color;
      }
    });
    return out.sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); });
  }

  /* ---------------- 结构化页面解析（与数据端同口径） ---------------- */
  var COORD_RE = /[（(]\s*(\d{1,4})\s*[,，]\s*(\d{1,4})\s*[)）]/;
  var LV_RE = /[Ll][Vv]\.?\s*(\d{1,2})/;
  var HHMMSS_RE = /(\d{1,2}):(\d{2}):(\d{2})/;

  function fixText(t) {
    return String(t || '').replace(/出证/g, '出征').replace(/领士/g, '领土');
  }

  function parsePage(boxes) {
    var all = fixText(boxes.map(function (b) { return b.text; }).join('  '));
    var lines = readLines(boxes);
    var land = { x: null, y: null, level: null, kind: '', name: '', path: '',
                 garrisonTroops: null, output: null, raw: all };
    var m = COORD_RE.exec(all);
    if (m) { land.x = parseInt(m[1], 10); land.y = parseInt(m[2], 10); }
    m = LV_RE.exec(all); if (m) land.level = parseInt(m[1], 10);
    m = /守军兵力\s*(\d+)/.exec(all); if (m) land.garrisonTroops = parseInt(m[1], 10);
    m = /([\u4e00-\u9fa5]+[-－][\u4e00-\u9fa5]+[-－][\u4e00-\u9fa5]+)/.exec(all);
    if (m) { land.path = m[1]; land.name = m[1].split(/[-－]/).pop(); }
    if (land.level !== null || land.garrisonTroops !== null) land.kind = '土地';

    var page = 'map';
    if (/请选择部队|出发点选择/.test(all)) page = 'pick';
    else if (/行军时长|到达时刻|大营|中军|前锋/.test(all)) page = 'confirm';
    else if (land.x !== null) page = 'land';

    var march = { arrive: '', duration: '', seconds: null, distance: null };
    m = /到达时刻\s*(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}:\d{2})/.exec(all);
    if (m) march.arrive = m[1];
    m = /行军时长\s*(\d{1,2}):(\d{2}):(\d{2})/.exec(all);
    if (m) {
      march.duration = m[0].replace(/行军时长\s*/, '');
      march.seconds = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
    }
    m = /距离\s*(\d+(?:\.\d+)?)/.exec(all); if (m) march.distance = parseFloat(m[1]);

    var team = { heroes: [], heroCount: 0, troops: [], totalTroops: null };
    ['大营', '中军', '前锋'].forEach(function (pos) {
      var re = new RegExp(pos + '[：:\\s]*([\\u4e00-\\u9fa5]{2,4})');
      var mm = re.exec(all);
      if (mm) team.heroes.push({ pos: pos, name: mm[1] });
    });
    team.heroCount = team.heroes.length;
    m = /总兵力\s*(\d+)/.exec(all); if (m) team.totalTroops = parseInt(m[1], 10);
    ['骑兵', '弓兵', '步兵', '器械', '水军'].forEach(function (t) {
      if (all.indexOf(t) >= 0) team.troops.push(t);
    });

    var enemies = boxes.filter(function (b) {
      return (b.color === 'red' || b.color === 'gold') && HHMMSS_RE.test(b.text);
    }).map(function (b) {
      var t = HHMMSS_RE.exec(b.text);
      return { text: b.text, clock: t ? t[0] : '', color: b.color, x: b.x, y: b.y,
               troop: '', troopScore: 0, source: 'color' };
    });

    var teams = boxes.filter(function (b) {
      return b.color === 'green' && /待命|行动|征兵|停留/.test(b.text);
    }).map(function (b) {
      var st = /待命|行动|征兵|停留/.exec(b.text);
      return { text: b.text, status: st ? st[0] : '', x: b.x, y: b.y, source: 'color' };
    });

    return {
      page: page, boxCount: boxes.length, lineCount: lines.length,
      land: land, march: march, team: team, teams: teams, enemies: enemies,
      builds: [], hasDispatch: /出征/.test(all), hasGarrison: /驻守/.test(all),
      raw: all
    };
  }

  /* ---------------- 图像识别主入口 ---------------- */
  function loadImage(dataUrl) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('图片加载失败')); };
      img.src = dataUrl;
    });
  }

  function analyze(dataUrl) {
    return loadImage(dataUrl).then(function (img) {
      var W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
      var cv = document.createElement('canvas');
      cv.width = W; cv.height = H;
      var ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return ocr(dataUrl).then(function (r) {
        if (!r.ok) throw new Error(r.error || '识别失败');
        var boxes = r.boxes || [];
        tagColors(ctx, W, H, boxes);
        return {
          ok: true, width: W, height: H,
          engine: r.engine || 'mlkit-chinese', quality: r.quality || 'high',
          offline: !S.remote, capabilities: CAPS.slice(),
          boxes: boxes, lines: readLines(boxes), page: parsePage(boxes)
        };
      });
    });
  }

  /* ---------------- 界面 ---------------- */
  function health() {
    if (S.remote) return { ok: true, engine: 'remote', offline: false };
    if (!hasNative()) return { ok: false, error: '未内置识别引擎' };
    try { return JSON.parse(window.STZB.visionHealth()); }
    catch (e) { return { ok: true, engine: 'mlkit-chinese', offline: true }; }
  }

  function open() {
    var box = $('visionScreen');
    if (!box) return;
    box.style.display = 'block';
    var h = health();
    if (h.ok) {
      status('<b style="color:#2e9e5b">● 引擎就绪</b>　' + esc(h.engine || 'mlkit-chinese') +
        '　离线识别　能力：' + esc(CAPS.join(' / ')));
      say('选择一张游戏截图，然后点「文字识别」或「图像识别」。\n\n' +
        '文字识别：输出带坐标的文本框。\n' +
        '图像识别：额外做颜色标注、版式还原与页面结构化解析（地块 / 行军 / 阵容 / 敌方标签）。');
    } else {
      status('<b style="color:#d9534f">● 引擎不可用</b>　' + esc(h.error || ''));
      say('识别引擎未就绪，请升级客户端到 1.5.0 及以上。');
    }
  }
  function close() { var box = $('visionScreen'); if (box) box.style.display = 'none'; }

  function preview(dataUrl, name) {
    var el = $('visionPreview');
    if (el) el.innerHTML = '<div class="hint tiny">' + esc(name || '已选择图片') + '</div>' +
      '<img alt="待识别图片" src="' + dataUrl + '" style="max-width:100%;max-height:200px;border-radius:8px;margin-top:6px">';
  }

  function run(kind) {
    if (!S.dataUrl) { say('请先点「选择图片」挑一张截图'); return; }
    say('正在识别，请稍候…');
    var t0 = Date.now();
    var job = kind === 'vision' ? analyze(S.dataUrl) : ocr(S.dataUrl);
    job.then(function (r) {
      var secs = ((Date.now() - t0) / 1000).toFixed(1);
      var boxes = r.boxes || [];
      var lines = boxes.map(function (b) {
        return '[' + (b.color || '-') + '] ' + b.text + '  (' + b.x + ',' + b.y + ')';
      });
      say('识别完成 ' + secs + 's · ' + boxes.length + ' 个文本框 · 引擎 ' + (r.engine || '?') +
        '\n\n' + lines.join('\n') +
        (r.page ? '\n\n=== 图像识别结构化结论 ===\n' + JSON.stringify(r.page, null, 2) : ''));
    }).catch(function (e) { say('识别失败：' + (e && e.message ? e.message : e)); });
  }

  /** 原生选图回调：window.__visionShotCb(dataUrl, name) */
  window.__visionShotCb = function (dataUrl, name) {
    if (!dataUrl) { say('已取消选图'); return; }
    S.dataUrl = dataUrl; S.name = name || '';
    preview(dataUrl, S.name);
    say('图片已就绪（' + S.name + '），点「文字识别」或「图像识别」开始。');
  };

  /** 可选：切到局域网里的 PC 独立识别服务，接口形状不变。 */
  function setRemote(base) { S.remote = String(base || '').replace(/\/+$/, ''); }

  window.Vision = {
    ocr: ocr, analyze: analyze, health: health, open: open, close: close,
    parsePage: parsePage, readLines: readLines, setRemote: setRemote,
    capabilities: CAPS.slice()
  };

  function bind() {
    var b;
    b = $('visionClose'); if (b) b.onclick = close;
    b = $('visionPick'); if (b) b.onclick = function () {
      if (hasNative() && window.STZB.pickImageForVision) window.STZB.pickImageForVision();
      else say('客户端未内置选图能力，请升级到 1.5.0 及以上');
    };
    b = $('visionOcr'); if (b) b.onclick = function () { run('ocr'); };
    b = $('visionAnalyze'); if (b) b.onclick = function () { run('vision'); };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
