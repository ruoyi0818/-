/* 公众号绑定（安卓端个人主页）
 * ---------------------------------------------------------------
 * 后端接口（服务端 wechat.js，挂在 /api/platform/wechat）：
 *   GET    /bind-status   → { configured, bound, boundAt, code, scope, howto }
 *   GET    /code          → 同上的固定 8 位绑定码（老接口，留着兼容）
 *   POST   /rotate-code   → 换一个绑定码（原码立刻失效，已绑定的微信不受影响）
 *   DELETE /bind          → 解除绑定
 * 绑定码是「每账号固定 8 位、长期有效」，网页端个人资料里一直有；
 * 手机端以前没有这块，用户只能去网页端抄 —— 这里补齐，位置在「账号类型 / 同盟 ID」页。
 */
(function () {
  var WX = { loading: false, st: null, err: '' };

  function wxCfgOk(st) {
    // 服务端没配 Token 时公众号本身没接入，页面只需要说明情况
    return !!(st && st.configured);
  }

  function wxCodeHtml(code) {
    return '<div style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:26px;' +
      'letter-spacing:6px;font-weight:700;color:var(--brand,#2f9e6e);user-select:all;margin:6px 0 4px">' +
      code + '</div>';
  }

  function wxStatusChip(st) {
    if (!st.configured) return '<span class="tag">公众号未接入</span>';
    return st.bound
      ? '<span class="tag on">已绑定</span>'
      : '<span class="tag">未绑定</span>';
  }

  function wxBodyHtml() {
    var st = WX.st;
    if (WX.err) {
      return '<div class="hint" style="color:var(--brand2,#e24b4a)">' + WX.err + '</div>' +
        '<div style="margin-top:8px"><button class="ex-btn" id="wxRetry" type="button">重试</button></div>';
    }
    if (!st) return '<div class="hint">读取中…</div>';
    if (!wxCfgOk(st)) {
      return '<div class="hint">公众号还没接入（服务端缺少 Token 配置），站长配置好之后这里就能用。</div>';
    }
    var code = String(st.code || '');
    var head = '<div class="kv"><span>绑定状态</span><b>' + wxStatusChip(st) +
      (st.bound && st.boundAt ? ' · ' + esc(String(st.boundAt).slice(0, 16)) : '') + '</b></div>';
    if (st.bound && st.scope) {
      head += '<div class="kv"><span>数据范围</span><b>' + esc(st.scope) + '</b></div>';
    }
    if (!code) {
      return head + '<div class="hint">绑定编号生成失败，刷新本页重试，或联系站长。</div>';
    }
    var tip = st.bound
      ? '<div class="hint">已绑定：公众号里的查询都用你账号的数据（有同盟自动查同盟，没同盟查个人库）。</div>'
      : '<div class="hint">还没绑定。把下面这串数字发到公众号里<b>一次</b>即可 —— 直接发数字，<b>不用加「绑定」二字</b>。</div>';
    var btns = '<div class="btns" style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="ex-btn go" id="wxCopy" type="button">复制编号</button>' +
      '<button class="ex-btn" id="wxRotate" type="button">换一个</button>' +
      (st.bound ? '<button class="ex-btn" id="wxUnbind" type="button">解除绑定</button>' : '') +
      '</div>';
    return head + wxCodeHtml(code) + tip + btns;
  }

  function wxPaint() {
    var box = document.getElementById('exAcWx');
    if (!box) return;
    box.innerHTML = wxBodyHtml();
    var cp = document.getElementById('wxCopy');
    if (cp) cp.onclick = function () {
      var code = String((WX.st && WX.st.code) || '');
      var txt = code;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt);
        } else {
          var ta = document.createElement('textarea');
          ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
        }
        toast('已复制：' + txt);
      } catch (e) { toast('复制失败，请手动抄一下：' + txt); }
    };
    var rt = document.getElementById('wxRotate');
    if (rt) rt.onclick = function () {
      dbmConfirm('换码后原来那串立即失效；已经绑定的微信不受影响。继续？', function () {
        rt.disabled = true;
        pPost('/wechat/rotate-code', {}, 30).then(function (d) {
          WX.st = Object.assign({}, WX.st || {}, { code: (d && d.code) || '' });
          wxPaint();
          toast('新绑定编号：' + ((d && d.code) || ''));
        }).catch(function (e) {
          rt.disabled = false;
          toast('换码失败：' + ((e && e.message) || e));
        });
      });
    };
    var un = document.getElementById('wxUnbind');
    if (un) un.onclick = function () {
      dbmConfirm('解除后公众号里就查不到你账号的数据了，确定解除？', function () {
        un.disabled = true;
        pDel('/wechat/bind', null, 30).then(function () {
          toast('已解除微信绑定');
          wxLoad();
        }).catch(function (e) {
          un.disabled = false;
          toast('解绑失败：' + ((e && e.message) || e));
        });
      });
    };
    var re = document.getElementById('wxRetry');
    if (re) re.onclick = wxLoad;
  }

  function wxLoad() {
    if (WX.loading) return;
    WX.loading = true;
    WX.err = '';
    pGet('/wechat/bind-status', null, 30).then(function (st) {
      WX.st = st || {};
      WX.loading = false;
      wxPaint();
    }).catch(function (e) {
      WX.loading = false;
      WX.err = '读取绑定信息失败：' + ((e && e.message) || e);
      wxPaint();
    });
  }

  /** 供 app.html 的「账号类型 / 同盟 ID」页挂载 */
  window.renderWechatBindCard = function () {
    if (!WX.st && !WX.loading) wxLoad();
    else wxPaint();
  };
  window.wxReloadBind = function () { WX.st = null; WX.err = ''; wxLoad(); };
})();
