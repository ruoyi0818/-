/* =========================================================================
   pages.js —— 其余服务端页面（与 PC 端 desktop-client/client/pages 一一对应）
   队伍查询 / 战场监控 / 数据看板 / 战场沙盘 / 同盟任务 / 同盟管理 /
   数据管理 / 论坛 / 反馈 / 会员订阅 / 数据获取 / 服务环境
   ========================================================================= */

/* 统一的分派入口（app.html 的 setView 调它） */
function renderRemote(v) {
  const needNet = ['sim', 'analysis', 'compare', 'codex', 'teams', 'battlefield',
    'dashboard', 'sandbox', 'tasks', 'alliance', 'data', 'forum',
    'feedback', 'subscribe', 'memberDistribute', 'battlefield', 'service', 'command',
    'mystats', 'logiceditor', 'road',
    'coord', 'serverTeams', 'memberFile', 'valueAdded',
    'kai', 'groupWu', 'develop', 'winRate', 'lineup', 'analytics', 'battleCompare'];
  if (needNet.indexOf(v) >= 0 && !cfgReady()) {
    $('view').innerHTML = needCfgBox();
    return;
  }
  switch (v) {
    case 'sim': renderSim(); break;
    case 'analysis': renderAnalysis(); break;
    case 'compare': renderCompare(); break;
    case 'codex': renderCodex(); break;
    case 'teams': renderTeams(); break;
    case 'battlefield': renderBattlefield(); break;
    case 'dashboard': renderDashboard(); break;
    case 'sandbox': renderSandbox(); break;
    case 'tasks': renderTasks(); break;
    case 'alliance': renderAlliance(); break;
    case 'data': renderDataPage(); break;
    case 'forum': renderForum(); break;
    case 'feedback': renderFeedback(); break;
    case 'subscribe': renderSubscribe(); break;
    case 'memberDistribute': renderMemberDistribute(); break;
    case 'allySync': renderAllySync(); break;
    case 'capture': renderCapturePage(); break;
    case 'service': renderService(); break;
    case 'command': renderCommand(); break;
    case 'mystats': renderMyStats(); break;
    case 'logiceditor': renderLogicEditor(); break;
    case 'road': renderRoad(); break;
    /* pages2.js：对齐网页端补齐的精简页 */
    case 'kai': renderKai(); break;
    case 'groupWu': renderGroupWu(); break;
    case 'develop': renderDevelop(); break;
    case 'winRate': renderWinRate(); break;
    case 'lineup':
      // 完整版（对位详情 + 推演推荐 + 对位矩阵 + 导入模拟器）在 lineup-pro.js
      if (typeof renderLineupPro === 'function') renderLineupPro();
      else renderLineup();
      break;
    case 'analytics':
      // 完整版 10 页签在 analytics-pro.js
      if (typeof renderAnalyticsPro === 'function') renderAnalyticsPro();
      else renderAnalytics();
      break;
    case 'battleCompare':
      // 完整版（模拟器重跑 + 7 维吻合度 + 波动判定 + 归因）在 compare-pro.js
      if (typeof renderBattleComparePro === 'function') renderBattleComparePro();
      else renderBattleCompare();
      break;
    case 'valueAdded':
      // 网页端「增值功能中心」8 页签的安卓移植版（value-added-pro.js）
      if (typeof renderValueAdded === 'function') renderValueAdded();
      else $('view').innerHTML = '<div class="empty">增值中心未加载</div>';
      break;
    default: $('view').innerHTML = '<div class="empty">页面 ' + esc(v) + ' 尚未实现</div>';
  }
}

/* ---------------------------- 队伍查询 ----------------------------
 * 两个通道，与网页端 teamQuery 页一致：
 *  ① 全盟队伍查询（登录）：GET /api/platform/teams —— 支持武将/战法/等级/我方敌方筛选、分页、分享链接
 *  ② 敌方快照查询（免登录口径）：GET /api/platform/public/teams —— 按同盟号查敌方队伍快照 + 拉取最新
 */
S.teams = { code: '', kw: '', minLv: '', maxLv: '', list: [], cur: null, ex: null, meta: null };

/* 拆迁队判据 —— 与服务端 db.js / land_push.js、安卓 LandWatch.kt 同一份口径：
 *   ① 带 冲车 / 云梯 / 投石轰击 / 陷阵营（含土垒督战变体）任一战法
 *   ② 队伍最高等级 1~29（30 级及以上才算主力）
 * 等级未知（0/空）不判拆迁，避免老数据因为读不到等级被整队隐藏。 */
const DEMOLISH_SKILLS = ['冲车', '云梯', '投石轰击', '陷阵营', '土垒督战'];
function isDemolishTeam(t) {
  if (!t) return false;
  if (t.demolish === true) return true;
  const hit = (name) => DEMOLISH_SKILLS.some(k => String(name || '').indexOf(k) >= 0);
  const skills = Array.isArray(t.skillNames) ? t.skillNames : (Array.isArray(t.skills) ? t.skills : []);
  if (skills.some(s => hit((s && s.name) || s))) return true;
  const heroes = t.heros || t.heroes || [];
  for (const h of heroes) {
    const sk = (h && h.skills) || [];
    if (sk.some(s => hit((s && s.name) || s))) return true;
  }
  const lv = Number(t.levelMax != null ? t.levelMax : t.level_max) || 0;
  return lv >= 1 && lv <= 29;
}

/** 把「玩家分组」里的拆迁队滤掉并修正队伍数。
 *  为什么前端还要再滤一遍：本机内核是构建快照，它的 queryPlayerTeams 可能还是
 *  「只看战法」的旧口径（新版加了 1~29 级），云端才是新的 —— 两边都要同一结果，
 *  就以前端这份判据兜底，反正数据已经取到手里了。 */
function stripDemolishGroups(list, on) {
  if (!on) return list || [];
  return (list || []).map(g => {
    const all = (g && g.teams) || [];
    if (!all.length) return g;
    const keep = all.filter(t => !isDemolishTeam(t));
    if (keep.length === all.length) return g;
    return Object.assign({}, g, { teams: keep, teamCount: keep.length, demolishHidden: all.length - keep.length });
  });
}
// 全盟队伍查询状态（与网页端 tq 对应）
// 【2026-12-01】noD 默认开：拆迁队（冲车/云梯/投石轰击/陷阵营 或 等级 1~29）
// 用户口径是「队伍查询里不要拆迁队」，默认就滤掉，想看再点开。
const TQ = { kw: '', hero: '', skill: '', side: '', noD: true, page: 0, size: 12,
  totalPages: 0, total: 0, our: 0, enemy: 0, list: [], loading: false, err: '', loaded: false };

// 同盟号：区号-四位字母（X6795-LTSC）；容忍小写、全角横线、漏写横线（X6795LTSC）
function normTeamCode(raw) {
  let c = String(raw || '').trim().toUpperCase().replace(/[\uFF0D\u2014\u2013_]/g, '-').replace(/\s+/g, '');
  c = c.replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (c && c.indexOf('-') < 0) {
    const m = /^([0-9A-Z]{1,8})([A-Z]{4})$/.exec(c);
    if (m) c = m[1] + '-' + m[2];
  }
  return c;
}

function renderTeams() {
  const t = S.teams;
  const cf = (typeof CF !== 'undefined') ? CF : null;
  const bound = !!(cf && (cf.allianceId || cf.allianceName));
  const selfCode = (cf && cf.alliancePublicId) ? String(cf.alliancePublicId).toUpperCase() : '';
  if (selfCode && !t.code) t.code = selfCode;
  const hint = bound
    ? '已按你绑定的同盟 <b>' + esc(cf.allianceName || selfCode) + '</b> 查询，不用输同盟号；要查别的同盟，把同盟号填进来再点查询。'
    : '输入任意同盟号即可查该同盟抓到的敌方队伍（不用登录）。登录且已加入同盟的账号会自动查自己同盟。';
  $('view').innerHTML =
    // ── 全盟队伍查询（与网页端 /platform/teams 同一接口）──
    '<div class="card" style="border-color:var(--brand)">' +
    '<div class="row"><b>队伍查询</b><span class="hint"> · 和网页端同一份全盟队伍库</span></div>' +
    '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">' +
      '<span class="chip' + (TQ.side === '' ? ' on' : '') + '" data-tqside="">全部</span>' +
      '<span class="chip' + (TQ.side === 'our' ? ' on' : '') + '" data-tqside="our">我方</span>' +
      '<span class="chip' + (TQ.side === 'enemy' ? ' on' : '') + '" data-tqside="enemy">敌方</span>' +
      '<span class="chip' + (TQ.noD ? ' on' : '') + '" data-tqnod="1">不含拆迁队</span>' +
    '</div>' +
    '<div class="frm" style="margin-top:6px">' +
      '<div class="fi"><label>玩家名筛选</label><input id="tqKw" value="' + esc(TQ.kw) + '" placeholder="玩家名 / 同盟名" /></div>' +
      '<div class="fi"><label>指定武将</label><input id="tqHero" value="' + esc(TQ.hero) + '" placeholder="如 曹操" /></div>' +
      '<div class="fi"><label>指定战法</label><input id="tqSkill" value="' + esc(TQ.skill) + '" placeholder="如 反计之策" /></div>' +
      '<div class="fi"><label>最低等级</label><input id="tqMin" type="number" value="' + esc(S.teams.minLv) + '" /></div>' +
      '<div class="fi"><label>最高等级</label><input id="tqMax" type="number" value="' + esc(S.teams.maxLv) + '" /></div>' +
    '</div>' +
    '<div class="row" style="gap:8px;margin-top:8px">' +
      '<button class="mini" id="tqGo" style="background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">查询</button>' +
      '<button class="mini" id="tqReset">重置</button>' +
    '</div>' +
    '<div id="tqMeta" class="hint" style="margin-top:6px"></div></div>' +
    '<div id="tqBody">' + loadingBox('查询中…') + '</div>' +
    // ── 敌方快照查询（免登录口径，按同盟号）──
    '<div class="card" style="margin-top:10px;border-color:var(--brand2)">' +
    '<div class="row"><b>敌方快照查询</b><span class="hint"> · 免登录，按同盟号</span></div>' +
    '<div class="hint">' + hint + '</div>' +
    '<div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">' +
      '<input id="tmCode" value="' + esc(t.code) + '" placeholder="已加入同盟可留空" style="flex:1;min-width:140px;text-transform:uppercase" />' +
      '<button class="mini" id="tmPull" style="background:var(--brand2);color:#fff">拉取最新</button>' +
      '<button class="mini" id="tmGo">查询快照</button></div>' +
    '<div id="tmMeta" class="hint" style="margin-top:6px"></div></div>' +
    '<div id="tmBody"></div>';

  // ── 全盟队伍查询事件 ──
  document.querySelectorAll('[data-tqside]').forEach(c => c.onclick = () => { TQ.side = c.dataset.tqside; TQ.page = 0; renderTeams(); tqLoad(); });
  const nod = document.querySelector('[data-tqnod]');
  if (nod) nod.onclick = () => { TQ.noD = !TQ.noD; TQ.page = 0; renderTeams(); tqLoad(); };
  const rd = v => (v || '').trim();
  $('tqGo').onclick = () => {
    TQ.kw = rd($('tqKw').value); TQ.hero = rd($('tqHero').value); TQ.skill = rd($('tqSkill').value);
    S.teams.minLv = rd($('tqMin').value); S.teams.maxLv = rd($('tqMax').value);
    TQ.page = 0; tqLoad();
  };
  $('tqReset').onclick = () => {
    TQ.kw = TQ.hero = TQ.skill = ''; TQ.side = ''; TQ.noD = true; TQ.page = 0;
    S.teams.minLv = S.teams.maxLv = '';
    renderTeams(); tqLoad();
  };
  ['tqKw', 'tqHero', 'tqSkill', 'tqMin', 'tqMax'].forEach(id => {
    const el = $(id); if (el) el.onkeydown = e => { if (e.key === 'Enter') $('tqGo').click(); };
  });

  // ── 快照查询事件（保留原逻辑）──
  $('tmCode').oninput = e => { S.teams.code = e.target.value; };
  $('tmGo').onclick = loadTeams;
  $('tmCode').onkeydown = e => { if (e.key === 'Enter') loadTeams(); };
  $('tmPull').onclick = pullTeams;

  // 已登录（拿得到 CF）或已经填了同盟号：进来直接查快照；全盟查询也直接拉
  if (t.code || cf) loadTeams();
  else {
    const el = $('tmBody');
    if (el) el.innerHTML = '<div class="empty">输入同盟号后点「查询快照」；登录且已加入同盟的账号不用输入。</div>';
  }
  tqLoad();
}

/* 前端兜底过滤（2026-12-02「筛选条件不生效」修复）。
 * 服务端/本机内核都支持 keyword/hero/skill/minLevel/maxLevel，但本机内核是构建快照，
 * 老版本可能不认某些参数 —— 数据已经在手里，再按同一口径过一遍，用户改了条件就一定看得到变化。
 * 注意：不动分页（服务端已分页），只过滤本页返回的玩家/队伍。 */
function tqClientFilter(list) {
  const kw = String(TQ.kw || '').toLowerCase();
  const hero = String(TQ.hero || '').toLowerCase();
  const skill = String(TQ.skill || '').toLowerCase();
  const lo = Number(S.teams.minLv) || 0, hi = Number(S.teams.maxLv) || 0;
  if (!kw && !hero && !skill && !lo && !hi) return list || [];
  const out = [];
  (list || []).forEach(g => {
    let teams = (g.teams || []).filter(t => {
      if (lo || hi) {
        const lv = Number(t.levelMax) || 0;
        if (lo && lv < lo) return false;
        if (hi && lv > hi) return false;
      }
      return true;
    });
    if (hero && !teams.some(t => (t.heros || []).some(h => String(h.name || '').toLowerCase().indexOf(hero) >= 0))) return;
    if (skill && !teams.some(t =>
      (t.skillNames || []).some(s => String(s).toLowerCase().indexOf(skill) >= 0) ||
      (t.heros || []).some(h => (h.skills || []).some(s => String(s.name || '').toLowerCase().indexOf(skill) >= 0)))) return;
    if (kw) {
      const hay = ((g.roleName || '') + ' ' + (g.allianceName || '')).toLowerCase();
      if (hay.indexOf(kw) < 0) return;
    }
    if (!teams.length) return;
    out.push(Object.assign({}, g, { teams: teams, teamCount: teams.length }));
  });
  return out;
}

/* 全盟队伍查询：/api/platform/teams —— 2026-12-01 起本机库优先（用户口径）。
 * 本机库没有这张表的数据时 pDataGet 自动回落云端，所以这里不用 try/catch 兜两层。 */
function tqLoad() {
  const body = $('tqBody');
  if (!body) return;
  TQ.loading = true;
  body.innerHTML = loadingBox('查询队伍…');
  const personal = !(typeof CF !== 'undefined' && CF && (CF.allianceId || CF.allianceName));
  pDataGet('/teams', {
    keyword: TQ.kw, hero: TQ.hero, skill: TQ.skill,
    side: TQ.side, noDemolish: TQ.noD ? '1' : '',
    exchange: '1', personal: personal ? '1' : '',
    minLevel: S.teams.minLv || '', maxLevel: S.teams.maxLv || '',
    page: TQ.page, size: TQ.size
  }, 40).then(d => {
    TQ.loading = false; TQ.loaded = true; TQ.err = '';
    TQ.list = tqClientFilter(stripDemolishGroups((d && d.content) || [], TQ.noD));
    TQ.totalPages = num(d && d.totalPages) || 1;
    TQ.total = num(d && d.totalElements) || 0;
    TQ.our = num(d && d.ourCount) || 0;
    TQ.enemy = num(d && d.enemyCount) || 0;
    TQ.ourUnion = (d && d.ourUnion) || '';
    tqDraw();
  }).catch(e => {
    TQ.loading = false; TQ.err = e.message || String(e);
    body.innerHTML = errBox('查询失败：' + TQ.err);
  });
}

function tqShareUrl(roleKey) {
  let base = '';
  try { base = String(STZB.serverBase()).replace(/\/+$/, ''); } catch (e) { /* 无站点地址就不带域 */ }
  return base + '/share-team.html?role=' + encodeURIComponent(roleKey || '');
}

function tqDraw() {
  const el = $('tqBody'); if (!el) return;
  const meta = $('tqMeta');
  if (meta) meta.innerHTML = '我方 ' + TQ.our + ' 人 · 敌方 ' + TQ.enemy + ' 人 · 共 ' + TQ.total + ' 名玩家' +
    (TQ.list.length !== TQ.total ? ' · 本页筛选后 ' + TQ.list.length + ' 人' : '') +
    (TQ.totalPages > 1 ? ' · 第 ' + (TQ.page + 1) + '/' + TQ.totalPages + ' 页' : '') +
    (TQ.noD ? ' · 已去拆迁' : '');
  if (!TQ.list.length) {
    el.innerHTML = '<div class="empty">队伍库里没有匹配记录。<br>同盟战报每拉取一次就会新增双方阵容，先在数据端打开一次战报页面。</div>';
    return;
  }
  el.innerHTML = '<div class="hint">点玩家看队伍与交换比；「分享」复制网页版阵容链接</div>' +
    TQ.list.map((r, i) => '<div class="card tight" data-tm="' + i + '" style="cursor:pointer">' +
      '<div class="row"><b style="font-size:13px">' + esc(r.roleName || '?') + '</b>' +
      (r.our ? '<span class="badge gold">我方</span>' : '<span class="badge">敌方</span>') +
      '<span class="badge">' + num(r.teamCount) + ' 队</span>' +
      (r.group ? '<span class="tag">' + esc(r.group) + '</span>' : '') +
      '<span style="flex:1"></span>' +
      (r.roleKey ? '<button class="mini" data-share="' + i + '">分享</button>' : '') +
      '</div>' +
      '<div class="meta">' + esc(r.allianceName || '') + (r.levelMax ? ' · Lv' + num(r.levelMax) : '') +
      (r.updateTime ? ' · 更新 ' + esc(String(r.updateTime).slice(0, 16)) : '') +
      (r.lastBattle ? ' · 最近出战 ' + esc(r.lastBattle) : '') + '</div>' +
      '</div>').join('') +
    (TQ.totalPages > 1
      ? '<div class="row" style="gap:8px;margin:8px 0">' +
        '<button class="mini" id="tqPrev"' + (TQ.page <= 0 ? ' disabled' : '') + '>上一页</button>' +
        '<span class="hint">第 ' + (TQ.page + 1) + ' / ' + TQ.totalPages + ' 页</span>' +
        '<button class="mini" id="tqNext"' + (TQ.page + 1 >= TQ.totalPages ? ' disabled' : '') + '>下一页</button></div>'
      : '');
  el.querySelectorAll('[data-tm]').forEach(x => {
    x.onclick = (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.share !== undefined) return;
      showTeamDetail(TQ.list[num(x.dataset.tm)]);
    };
  });
  el.querySelectorAll('[data-share]').forEach(btn => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const r = TQ.list[num(btn.dataset.share)] || {};
      const url = tqShareUrl(r.roleKey);
      copyText(url).then(ok => toast((ok ? '阵容链接已复制：' : '复制失败，请手动选中：') + url)).catch(() => toast(url));
    };
  });
  const prev = $('tqPrev'), next = $('tqNext');
  if (prev) prev.onclick = () => { if (TQ.page > 0) { TQ.page -= 1; tqLoad(); } };
  if (next) next.onclick = () => { if (TQ.page + 1 < TQ.totalPages) { TQ.page += 1; tqLoad(); } };
}

function copyText(txt) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(txt).then(() => true);
  } catch (e) { /* 降级 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch (e) { return Promise.resolve(false); }
}

function pullTeams() {
  let code = normTeamCode(S.teams.code);
  const cf = (typeof CF !== 'undefined') ? CF : null;
  if (!code && !(cf && (cf.allianceId || cf.allianceName))) { toast('请输入同盟号'); return; }
  S.teams.code = code;
  const btn = $('tmPull'); if (btn) btn.disabled = true;
  const body = $('tmBody'); if (body) body.innerHTML = loadingBox('正在从该同盟库拉取最新敌方队伍…');
  pPost('/public/teams/pull', code ? { code: code } : {}, 60).then(r => {
    toast('拉取完成：' + num(r.players) + ' 名敌方角色 / ' + num(r.totalTeams) + ' 支队伍');
    if (r.publicId && $('tmCode')) { S.teams.code = String(r.publicId); $('tmCode').value = r.publicId; }
    return loadTeams();
  }).catch(e => {
    const wait = e.retryAfter ? '（' + e.retryAfter + '秒后重试）' : '';
    const el = $('tmBody'); if (el) el.innerHTML = errBox('拉取失败：' + (e.message || e) + wait);
  }).finally(() => { const b = $('tmPull'); if (b) b.disabled = false; });
}

function loadTeams() {
  let code = normTeamCode(S.teams.code);
  S.teams.code = code;
  if ($('tmCode')) $('tmCode').value = code;
  const body = $('tmBody');
  if (body) body.innerHTML = loadingBox('查询中…');
  pGet('/public/teams', code ? { code: code } : null, 40).then(d => {
    S.teams.meta = d || {};
    // 服务端按登录账号认出的同盟号：回填到输入框，后续「拉取最新」也用它
    if (!code && d && d.publicId) {
      S.teams.code = String(d.publicId);
      if ($('tmCode')) $('tmCode').value = d.publicId;
    }
    renderTeamMeta();
    // 【2026-12-01】快照是云端生成的，可能还是「含拆迁」的旧快照；
    // 队伍查询口径统一在这里过一遍，卡片上的「N 队」才是主力队数。
    const items = stripDemolishGroups((d && d.players) || [], true);
    S.teams.list = items;
    renderTeamList();
  }).catch(e => {
    const el = $('tmBody');
    if (!el) return;
    if (e && e.status === 401) {
      el.innerHTML = '<div class="empty">还没有登录，也没有填同盟号。<br>登录并加入同盟后可以直接查询，或在上方填入同盟号。</div>';
      return;
    }
    el.innerHTML = errBox('查询失败：' + e.message);
  });
}

function renderTeamMeta() {
  const el = $('tmMeta'); if (!el) return;
  const d = S.teams.meta || {};
  if (d.empty || !d.updatedAt) { el.innerHTML = d.empty ? '该同盟暂无快照，点「拉取最新」获取。' : ''; return; }
  el.innerHTML = (d.viaSelf ? '<b>你绑定的同盟</b> · ' : '') +
    '同盟 <b>' + esc(d.allianceName || d.publicId || '') + '</b> · 敌方 ' + num(d.playerCount) +
    ' 人 / ' + num(d.totalTeams) + ' 队 · 同步于 ' + esc(String(d.updatedAt || '').slice(0, 16)) +
    (d.stale ? ' · <b style="color:var(--warn)">快照较旧，建议拉取最新</b>' : '');
}

function renderTeamList() {
  const t = S.teams;
  const el = $('tmBody'); if (!el) return;
  let items = (t.list || []).filter(r => {
    const kw = String(t.kw || '').trim().toLowerCase();
    if (kw && !String(r.roleName || '').toLowerCase().includes(kw)) return false;
    const lo = Number(t.minLv) || 0, hi = Number(t.maxLv) || 0, lv = Number(r.levelMax) || 0;
    if (lo && lv < lo) return false;
    if (hi && lv > hi) return false;
    return true;
  });
  if (!items.length) { el.innerHTML = '<div class="empty">没有匹配的敌方角色<br>点「拉取最新」同步该同盟快照</div>'; return; }
  el.innerHTML = '<div class="hint">共 ' + items.length + ' 名敌方角色</div>' +
    items.map((r, i) => '<div class="card tight" data-tm="' + i + '" style="cursor:pointer">' +
      '<div class="row"><b style="font-size:13px">' + esc(r.roleName || '?') + '</b>' +
      '<span class="badge">' + num(r.teamCount) + ' 队</span>' +
      '<span style="flex:1"></span><span class="sub2">' + esc(r.allianceName || '') + '</span></div>' +
      (r.updateTime ? '<div class="meta">最近更新 ' + esc(String(r.updateTime).slice(0, 16)) + '</div>' : '') +
      '</div>').join('');
  el.querySelectorAll('[data-tm]').forEach(x => {
    x.onclick = () => showTeamDetail(items[num(x.dataset.tm)]);
  });
}

function showTeamDetail(role) {
  if (!role) return;
  const key = role.roleKey || role.roleName || '';
  const el = $('tmBody');
  /* 2026-12-01：快照里的 teams 是云端全量（含拆迁），这里按统一口径滤掉。
     只滤显示，不动 role.teams —— 返回列表再进来还是同一份数据。 */
  const allTeams = role.teams || [];
  const preHidden = Number(role.demolishHidden) || 0;
  const teams = allTeams.filter(t => !isDemolishTeam(t));
  const hidden = (allTeams.length - teams.length) + preHidden;
  let h = '<div class="card"><div class="row"><b style="font-size:14px">' + esc(role.roleName || '?') + '</b>' +
    '<span style="flex:1"></span><button class="mini" id="tmBack">返回列表</button></div>' +
    '<div class="meta">' + esc(role.allianceName || '') + '　' + num(teams.length) + ' 支队伍' +
    (hidden > 0 ? '（已去拆迁 ' + hidden + ' 支）' : '') +
    (role.lastBattle ? '　最近出战 ' + esc(role.lastBattle) : '') + '</div></div>' +
    '<div class="subt">交换比<span class="num">按本盟参战视角</span></div>' +
    '<div class="card" id="tmEx">' + loadingBox('读取交换比…') + '</div>' +
    '<div class="subt">队伍</div><div id="tmTeams"></div>';
  el.innerHTML = h;
  $('tmBack').onclick = () => renderTeams();

  $('tmTeams').innerHTML = teams.length ? teams.map(t => {
    const side = { attack: '进攻', defend: '防守' }[t.side] || '';
    const heroes = (t.heros || t.heroes || []).slice(0, 3);
    return '<div class="card tight"><div class="row">' +
      '<b style="font-size:12.5px">' + esc(t.teamKey || '未知阵容') + '</b>' +
      (side ? '<span class="badge info">' + side + '</span>' : '') +
      '<span style="flex:1"></span><span class="sub2">Lv.' + esc(t.levelMax || '—') + ' · ' + esc(t.troop || '') + '</span>' +
      '</div>' +
      (heroes.length ? '<div class="row" style="gap:5px;margin-top:5px">' + heroes.map(hh =>
        '<span class="tag b">' + esc(hh.name || '') + (hh.level ? ' Lv' + hh.level : '') + '</span>').join('') + '</div>' : '') +
      '</div>';
  }).join('') : '<div class="hint">' + (hidden ? '这名角色只识别到拆迁队（已按口径隐藏）' : '这名角色还没有识别到队伍') + '</div>';

  if (!key) { $('tmEx').innerHTML = '<div class="hint">缺少角色标识，无法查询交换比</div>'; return; }
  pDataGet('/teams/detail', { role: key, noDemolish: '1' }, 30).then(d => {
    const ex = (d && d.exchange) || {};
    if (role.exchange && !Object.keys(ex.windows || {}).length) {
      // 公开快照自带 exchange 时优先用快照的
      const wins = (role.exchange.windows || {});
      if (Object.keys(wins).length) { ex.windows = wins; }
    }
    const wins = ex.windows || {};
    const box = $('tmEx');
    if (!box) return;
    if (!Object.keys(wins).length) { box.innerHTML = '<div class="hint">暂无交换比数据</div>'; return; }
    let s = '<div class="stats">';
    [['day', '今日'], ['week', '本周'], ['season', '赛季']].forEach(([k, nm]) => {
      const w = (wins[k] || {}).all || {};
      const nb = num(w.battles);
      s += statCardStat(nm + '·胜率', nb ? fmtEx(w.winExchange, 'win') : '—', num(w.winExchange) >= 1 ? 'pos' : 'neg') +
        statCardStat(nm + '·兵力', nb ? fmtEx(w.troopExchange, 'troop') : '—', num(w.troopExchange) >= 1 ? 'pos' : 'neg') +
        statCard(nm + '·战绩', fmtN(w.win) + '/' + fmtN(w.lose) + '/' + fmtN(w.draw), '');
    });
    box.innerHTML = s + '</div>';
  }).catch(e => {
    const box = $('tmEx');
    if (box) box.innerHTML = '<div class="hint">交换比获取失败：' + esc(e.message) + '</div>';
  });
}

function fmtEx(v, kind) {
  if (v === null || v === undefined) return kind === 'troop' ? '∞·无损' : '∞';
  return Number(v).toFixed(2);
}

/* ---------------------------- 战场监控 ---------------------------- */
S.battlefield = { kw: '', status: '', state: '', only: false, items: [], count: 0 };

const BF_STATUS = [['', '全部状态'], ['marching', '行军中'], ['arrived', '已到达'], ['returning', '返回中'], ['returned', '已返回']];
const BF_STATE = [['', '全部类型'], ['march', '出征'], ['transfer', '调动'], ['retreat', '撤退'], ['garrison', '驻守']];
// FP_TEXT 已在 app.html 内联脚本里定义（内联脚本先执行），这里不重复声明，
// 避免 const 重复声明抛错导致整个脚本不执行。

function renderBattlefield() {
  const b = S.battlefield;
  $('view').innerHTML =
    '<div class="card"><input id="bfKw" placeholder="搜索玩家 / 坐标" value="' + esc(b.kw) + '" />' +
    '<div class="frm" style="margin-top:4px">' +
    '<div class="fi"><select id="bfStatus">' + BF_STATUS.map(([v, n]) =>
      '<option value="' + v + '"' + (b.status === v ? ' selected' : '') + '>' + n + '</option>').join('') + '</select></div>' +
    '<div class="fi"><select id="bfState">' + BF_STATE.map(([v, n]) =>
      '<option value="' + v + '"' + (b.state === v ? ' selected' : '') + '>' + n + '</option>').join('') + '</select></div>' +
    '</div><div class="row" style="margin-top:8px">' +
    '<span class="chip' + (b.only ? ' on' : '') + '" id="bfOnly">只看未到达</span>' +
    '<span style="flex:1"></span>' +
    '<button class="mini" id="bfClear" style="border-color:var(--brand2);color:var(--brand2)">清空</button>' +
    '<button class="mini" id="bfGo" style="background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">刷新</button>' +
    '</div></div><div id="bfBody">' + loadingBox('读取实时行军…') + '</div>';

  $('bfKw').oninput = e => { S.battlefield.kw = e.target.value; };
  $('bfStatus').onchange = e => { S.battlefield.status = e.target.value; };
  $('bfState').onchange = e => { S.battlefield.state = e.target.value; };
  $('bfOnly').onclick = () => { S.battlefield.only = !S.battlefield.only; renderBattlefield(); };
  $('bfGo').onclick = loadBattlefield;
  $('bfClear').onclick = () => {
    /* 【审计修复】WebView 原生 confirm() 恒 false（点了没反应）—— 用页面内确认框 */
    var goClear = function () {
      pPost('/march/clear', {}, 30).then(() => { toast('已清空'); loadBattlefield(); })
        .catch(e => toast('清空失败：' + e.message));
    };
    if (typeof dbmConfirm === 'function') dbmConfirm('清空当前所有实时行军数据？', goClear);
    else if (confirm('清空当前所有实时行军数据？')) goClear();
  };
  loadBattlefield();
}

function loadBattlefield() {
  const b = S.battlefield;
  const el = $('bfBody');
  if (el) el.innerHTML = loadingBox('读取实时行军…');
  pGet('/march/list', {
    q: b.kw, status: b.status, state: b.state,
    onlyNotArrived: b.only ? '1' : '0',
  }, 30).then(d => {
    const items = (d && d.items) || [];
    S.battlefield.items = items;
    S.battlefield.count = (d && d.count) || items.length;
    const cnt = { garrison: 0, retreat: 0, march: 0, transfer: 0 };
    let fp = 0;
    items.forEach(t => {
      if (cnt[t.state] !== undefined) cnt[t.state]++;
      if (['exact', 'levelChange', 'drifted'].indexOf(t.fpKind) >= 0) fp++;
    });
    const sps = items.map(t => Number(t.panelSpeed)).filter(v => v > 0).sort((a, b) => a - b);
    const med = sps.length ? sps[Math.floor(sps.length / 2)] : null;
    const box = $('bfBody');
    if (!box) return;
    box.innerHTML = '<div class="stats">' +
      statCard('部队', items.length, '支') +
      statCard('出征/调动', cnt.march + ' / ' + cnt.transfer, '') +
      statCard('撤退/驻守', cnt.retreat + ' / ' + cnt.garrison, '') +
      statCard('阵容命中', fp, '支') +
      statCard('数据条数', S.battlefield.count, '条') +
      statCard('面板均速', med === null ? '—' : med.toFixed(1), '格/时') +
      '</div>' +
      (items.length ? items.map(marchCard).join('') : '<div class="empty">当前没有行军中部队<br>开数据获取后游戏里出一支部队就会出现在这里</div>');
  }).catch(e => { const el2 = $('bfBody'); if (el2) el2.innerHTML = errBox('读取失败：' + e.message); });
}

const STATE_TEXT2 = { garrison: '驻守', retreat: '撤退', march: '出征', transfer: '调动' };
const STATUS_TEXT2 = { marching: '行军中', arrived: '已到达', returning: '返回中', returned: '已返回', unknown: '未知' };

function marchCard(t) {
  const heroes = (t.heroes || []).slice().sort((a, b) => {
    const o = { '大营': 0, '中军': 1, '前锋': 2 };
    return (o[a.position] == null ? 9 : o[a.position]) - (o[b.position] == null ? 9 : o[b.position]);
  });
  const remain = t.remainSec;
  const st = (t.stateText || STATE_TEXT2[t.state] || '—');
  const stt = (t.statusText || STATUS_TEXT2[t.status] || '未知');
  const badges = [];
  if (['march', 'transfer', 'retreat', 'garrison'].indexOf(t.state) >= 0) badges.push('<span class="badge">' + esc(st) + '</span>');
  if (t.status) badges.push('<span class="badge ' + (t.status === 'arrived' ? 'win' : 'info') + '">' + esc(stt) + '</span>');
  if (t.demolish) badges.push('<span class="badge gold">拆迁</span>');
  return '<div class="card tight">' +
    '<div class="row"><b style="font-size:13px">' + esc(t.roleName || t.playerName || '?') + '</b>' +
    (t.unionName ? '<span class="sub2">[' + esc(t.unionName) + ']</span>' : '') +
    badges.join('') + '</div>' +
    '<div class="meta">' + esc(t.fromCoord || '--') + ' → <b style="color:var(--brand)">' + esc(t.toCoord || '--') + '</b>' +
    (remain != null && remain > 0 ? '　剩余 ' + fmtRemain(remain) : '') + '</div>' +
    (heroes.length ? '<div class="tags">' + heroes.map(h =>
      '<span class="tag b">' + esc(h.position || '') + ' ' + esc(h.name || '') +
      (h.level ? ' Lv' + h.level : '') + '</span>').join('') + '</div>'
      : '<div class="meta" style="color:var(--sub)">' + esc(FP_TEXT[t.fpKind] || t.fpKind || '等待匹配阵容') + '</div>') +
    '<div class="meta">' + (t.panelSpeed ? '速度 ' + Number(t.panelSpeed).toFixed(1) + ' 格/时' : '') +
    (t.distance ? '　距离 ' + esc(t.distance) : '') + '</div>' +
    '</div>';
}

/* ---------------------------- 数据看板 ---------------------------- */
S.dash = { aid: 0, alName: '', data: null };

function renderDashboard() {
  $('view').innerHTML = '<div id="dbBody">' + loadingBox('读取看板数据…') + '</div>';
  ensureAid().then(aid => Promise.all([
    pGet('/alliances', null, 30).catch(() => []),
    pGet('/alliances/' + aid + '/dashboard', null, 40).catch(e => ({ _err: e.message })),
    pGet('/alliances/' + aid + '/members', null, 40).catch(() => []),
    pGet('/alliances/' + aid + '/exchange', null, 40).catch(() => null),
  ])).then(([als, dash, members, ex]) => {
    const arr = Array.isArray(als) ? als : (als && als.items) || [];
    S.dash.data = { arr, dash, members, ex };
    drawDashboard();
  }).catch(e => {
    const b = $('dbBody');
    if (b) b.innerHTML = errBox('加载失败：' + e.message);
  });
}

function drawDashboard() {
  const d = S.dash.data || {};
  const members = Array.isArray(d.members) ? d.members : [];
  const dash = d.dash || {};
  const ex = d.ex || {};
  const n = members.length;
  const wuTotal = members.reduce((a, m) => a + num(m.weekWu), 0);
  const zeroWu = members.filter(m => num(m.weekWu) <= 0);
  const zeroFlip = members.filter(m => num(m.flipped) <= 0);

  const wins = ex.windows || {};
  let exHtml = '';
  if (Object.keys(wins).length) {
    exHtml = '<div class="stats">';
    [['day', '今日'], ['week', '本周'], ['season', '赛季']].forEach(([k, nm]) => {
      const w = (wins[k] || {}).all || {};
      exHtml += statCardStat(nm + '·胜率', num(w.battles) ? fmtEx(w.winExchange, 'win') : '—', num(w.winExchange) >= 1 ? 'pos' : 'neg') +
        statCardStat(nm + '·兵力', num(w.battles) ? fmtEx(w.troopExchange, 'troop') : '—', num(w.troopExchange) >= 1 ? 'pos' : 'neg');
    });
    exHtml += '</div>';
  } else {
    exHtml = '<div class="hint">暂无交换比数据（需要先有本盟战报）</div>';
  }

  // 武勋榜
  const ranked = members.slice().sort((a, b) => num(b.weekWu) - num(a.weekWu)).slice(0, 12);
  const top = Math.max(1, ...ranked.map(m => num(m.weekWu)));
  let wuBars = ranked.map(m =>
    '<div style="display:flex;align-items:center;gap:6px;font-size:11.5px;margin:2px 0">' +
    '<span style="width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.name || '') + '</span>' +
    '<span class="bar" style="flex:1;margin:0"><i style="width:' + (num(m.weekWu) / top * 100).toFixed(1) + '%;background:var(--brand)"></i></span>' +
    '<span style="width:56px;text-align:right;color:var(--sub)">' + fmtN(m.weekWu) + '</span></div>').join('');

  // 分组分布
  const dist = {};
  members.forEach(m => { const g = m.group || '未分组'; dist[g] = (dist[g] || 0) + 1; });
  const distHtml = Object.keys(dist).map(g =>
    '<span class="chip">' + esc(g) + ' <b>' + dist[g] + '</b></span>').join('');

  const fl = dash.frontline || {};
  const org = dash.org || {};
  const alerts = zeroWu.concat(zeroFlip.filter(m => zeroWu.indexOf(m) < 0));

  $('view').innerHTML =
    '<div class="card tight"><div class="row"><b style="font-size:13.5px">' +
    esc((d.arr.length && (d.arr.find(a => a.id === (S.dash.aid || 0)) || d.arr[0]) || {}).name || '当前同盟') + '</b>' +
    '<span style="flex:1"></span><button class="mini" id="dbGo">刷新</button></div>' +
    '<div class="meta">容量 ' + esc(org.memberCount || n) + ' / ' + esc(org.capacity || '—') +
    '　贡献分 ' + fmtN(dash.totalScore) + '</div></div>' +
    '<div class="stats">' +
    statCard('同盟人数', n, '人') +
    statCard('本周武勋', fmtN(wuTotal), '') +
    statCard('人均武勋', fmtN(n ? Math.round(wuTotal / n) : 0), '') +
    statCard('零武勋', zeroWu.length, '人') +
    statCard('零翻地', zeroFlip.length, '人') +
    statCard('今日攻防', num(fl.attacks) + num(fl.defends), '次') +
    '</div>' +
    '<div class="subt">交换比<span class="num">今日/本周/赛季</span></div>' + exHtml +
    '<div class="subt">今日土地</div>' +
    '<div class="card tight">' + kv('攻占', fmtN(fl.conquered) + ' 块') + kv('失守', fmtN(fl.lost) + ' 块') +
    kv('进攻次数', fmtN(fl.attacks)) + kv('防守次数', fmtN(fl.defends)) + '</div>' +
    '<div class="subt">武勋排行<span class="num">前 12</span></div><div class="card">' + (wuBars || '<div class="hint">暂无数据</div>') + '</div>' +
    '<div class="subt">分组分布</div><div class="chips">' + (distHtml || '<span class="chip">未分组 0</span>') + '</div>' +
    '<div class="subt">勤勉度预警<span class="num">' + alerts.length + ' 人</span></div>' +
    '<div class="card">' + (alerts.length ? alerts.slice(0, 40).map(m => {
      const tags = [];
      if (num(m.weekWu) <= 0) tags.push('零武勋');
      if (num(m.flipped) <= 0) tags.push('零翻地');
      return '<div class="trow"><div class="l"><span class="nm">' + esc(m.name) + '</span></div>' +
        '<div class="r" style="color:var(--brand2)">' + tags.join(' ') + '</div></div>';
    }).join('') : '<div class="hint">全员达标，没有零武勋 / 零翻地成员</div>') + '</div>';

  const g = $('dbGo');
  if (g) g.onclick = renderDashboard;
}

/* ---------------------------- 战场沙盘 ---------------------------- */
S.sandbox = { aid: 0, data: null, cands: [], minX: '', minY: '', maxX: '', maxY: '' };

function renderSandbox() {
  $('view').innerHTML = '<div id="sbBody">' + loadingBox('读取沙盘数据…') + '</div>';
  ensureAid().then(aid => {
    S.sandbox.aid = aid;
    return Promise.all([
      pGet('/sandbox', { allianceId: aid }, 60),
      // 老服务端没有这个接口，取不到就当没有候选，仍然可以手动填
      pGet('/sandbox/ally-candidates', { allianceId: aid }, 30).catch(() => null),
    ]);
  }).then(pair => {
    S.sandbox.data = pair[0] || {};
    S.sandbox.cands = (pair[1] && pair[1].candidates) || [];
    drawSandbox();
  }).catch(e => {
    const b = $('sbBody');
    if (!b) return;
    if (cmdIsGate(e)) {
      // 战场沙盘为高级同盟会员专属
      const gi = cmdGateInfo(e);
      b.innerHTML = cmdGateBox(gi.needTier, gi.tier, gi.tierLabel, '战场沙盘');
      const up = $('cmdUpgrade');
      if (up) up.onclick = () => setView('subscribe');
      const up2 = $('cmdUpgradeGo');
      if (up2) up2.onclick = () => setView('overview');
      return;
    }
    b.innerHTML = errBox('沙盘加载失败：' + e.message + '<br>沙盘按同盟隔离，先确认账号已加入同盟');
  });
}

function drawSandbox() {
  const d = S.sandbox.data || {};
  const tiles = d.tiles || d.points || [];
  const allies = d.allies || [];
  const actions = d.actions || [];
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  tiles.forEach(t => {
    const x = num(t.x), y = num(t.y);
    if (!x && !y) return;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  });
  if (minX > maxX) { minX = 0; maxX = 1000; minY = 0; maxY = 1000; }

  const added = {};
  allies.forEach(a => { added[a.name] = 1; });
  // 候选同盟：优先用服务端从战报统计出来的名字（同步占地的口径完全一致），
  // 再补上已落地块的归属名，保证「刚同步完就能选到」。
  const pool = {};
  (S.sandbox.cands || []).forEach(c => {
    const n = String((c && c.name) || '').trim();
    if (!n || n === 'null') return;
    pool[n] = { reports: num(c.reports), coords: num(c.coords), tiles: 0 };
  });
  tiles.forEach(t => {
    const n = (t.ownerName == null ? '' : String(t.ownerName)).trim();
    if (!n || n === 'null' || n === 'undefined') return;
    if (!pool[n]) pool[n] = { reports: 0, coords: 0, tiles: 0 };
    pool[n].tiles += 1;
  });
  const cands = Object.keys(pool)
    .filter(n => !added[n])
    .sort((a, b) => (pool[b].reports + pool[b].tiles) - (pool[a].reports + pool[a].tiles));
  const label = n => {
    const p = pool[n];
    const bits = [];
    if (p.reports) bits.push(p.reports + ' 份战报');
    if (p.coords) bits.push(p.coords + ' 处坐标');
    if (p.tiles) bits.push('已占 ' + p.tiles + ' 格');
    return esc(n) + (bits.length ? '（' + bits.join(' · ') + '）' : '');
  };
  const manualOnly = !cands.length;
  const pick =
    '<div class="fi" style="flex:1 1 100%"><label>' + (manualOnly ? '同盟名称' : '选择同盟（来自战报）') + '</label>' +
    (manualOnly ? '' :
      '<select id="sbPick">' +
      cands.map(n => '<option value="' + esc(n) + '">' + label(n) + '</option>').join('') +
      '<option value="__manual">其他同盟，手动填写</option></select>') +
    '<input id="sbName" placeholder="需与战报中的同盟名完全一致"' + (manualOnly ? '' : ' hidden') + ' /></div>';

  $('view').innerHTML =
    '<div class="card tight"><div class="row"><b style="font-size:13px">战场沙盘</b>' +
    '<span style="flex:1"></span><button class="mini" id="sbSync">同步战报</button>' +
    '<button class="mini" id="sbGo">刷新</button></div>' +
    '<div class="meta">范围 ' + fmtN(minX) + ',' + fmtN(minY) + ' → ' + fmtN(maxX) + ',' + fmtN(maxY) +
    '　地块 ' + tiles.length + '　识别操作 ' + actions.length + '</div></div>' +
    '<canvas id="sbMap" style="width:100%;height:260px;background:#0c1017;border:1px solid var(--line);border-radius:10px;display:block"></canvas>' +
    // ── 查看范围（与网页端 /sandbox/range 同一接口）──
    '<div class="card"><div class="frm"><div class="fi"><label>查看范围（1–1501，至少 10×10 格）</label>' +
    '<div class="row" style="gap:6px">' +
    '<input id="sbMinX" type="number" placeholder="X1" value="' + esc(d.minX != null ? d.minX : '') + '" style="width:70px" />' +
    '<input id="sbMinY" type="number" placeholder="Y1" value="' + esc(d.minY != null ? d.minY : '') + '" style="width:70px" />' +
    '<input id="sbMaxX" type="number" placeholder="X2" value="' + esc(d.maxX != null ? d.maxX : '') + '" style="width:70px" />' +
    '<input id="sbMaxY" type="number" placeholder="Y2" value="' + esc(d.maxY != null ? d.maxY : '') + '" style="width:70px" />' +
    '</div></div></div>' +
    '<div class="row" style="gap:8px;margin-top:6px">' +
    '<button class="mini" id="sbSaveRange">保存查看范围</button>' +
    '<button class="mini" id="sbWinPush">胜败推送：' + (d.winPush ? '开' : '关') + '</button></div>' +
    '<div class="hint tiny" style="margin-top:4px">范围保存后下次同步按新范围重推地块；胜败推送开着时抓到新战报会在坐标闪绿/红（指挥可开关）</div></div>' +
    '<div class="subt">参战同盟<span class="num">' + allies.length + '/5</span></div>' +
    '<div class="card">' + (allies.length ? allies.map(a =>
      '<div class="trow"><div class="l"><span style="width:9px;height:9px;border-radius:50%;background:' +
      (a.side === 'red' ? '#e74c3c' : '#3498db') + '"></span><span class="nm">' + esc(a.name) + '</span>' +
      (a.relation ? '<span class="badge">' + esc(a.relation) + '</span>' : '') + '</div>' +
      '<div class="r"><span class="mini" data-sbdel="' + num(a.id) + '" style="font-size:10px">删除</span></div></div>').join('')
      : '<div class="hint">尚未添加同盟，添加后战报地块才会着色</div>') + '</div>' +
    '<div class="card"><div class="frm">' + pick +
    '<div class="fi"><label>阵营</label><select id="sbSide"><option value="blue">蓝方（我方）</option><option value="red">红方（敌方）</option></select></div>' +
    '<div class="fi"><label>关系</label><input id="sbRel" placeholder="如 敌对/友盟" /></div></div>' +
    (manualOnly
      ? '<div class="hint">战报里还没有可用于识别的同盟名，可先点「同步战报」，或在这里手动填写。</div>'
      : '<div class="hint">列表来自战报中的占领记录，名字与战报完全一致才能正确着色。</div>') +
    '<button class="bigbtn ghost" id="sbAdd" style="margin-bottom:0">加入沙盘</button></div>' +
    '<div class="subt">前线<span class="num">按日期</span></div>' +
    '<div id="sbFront">' + loadingBox('读取前线…') + '</div>';

  drawSandboxMap(tiles, allies, minX, minY, maxX, maxY);

  $('sbGo').onclick = renderSandbox;
  // 查看范围：保存到服务端（/sandbox/range），下次同步按新范围重推
  const sr = $('sbSaveRange');
  if (sr) sr.onclick = () => {
    const v = id => Number($(id).value);
    const x1 = v('sbMinX'), y1 = v('sbMinY'), x2 = v('sbMaxX'), y2 = v('sbMaxY');
    if ([x1, y1, x2, y2].some(n => !Number.isFinite(n))) { toast('请填写完整的范围坐标'); return; }
    if (x1 < 1 || y1 < 1 || x2 > 1501 || y2 > 1501) { toast('坐标需在 1–1501 之间'); return; }
    if (Math.max(x1, x2) - Math.min(x1, x2) < 9 || Math.max(y1, y2) - Math.min(y1, y2) < 9) { toast('范围至少 10×10 格'); return; }
    sr.disabled = true;
    pPost('/sandbox/range', {
      allianceId: S.sandbox.aid,
      minX: Math.min(x1, x2), minY: Math.min(y1, y2),
      maxX: Math.max(x1, x2), maxY: Math.max(y1, y2)
    }, 30).then(() => { toast('已保存，重新同步后生效'); renderSandbox(); })
      .catch(e => { toast('保存失败：' + e.message); sr.disabled = false; });
  };
  // 胜败推送开关（指挥权限；服务端会拒）
  const wp = $('sbWinPush');
  if (wp) wp.onclick = () => {
    wp.disabled = true;
    pPost('/sandbox/win-push', { allianceId: S.sandbox.aid, enabled: d.winPush ? 0 : 1 }, 30)
      .then(out => { toast(out.winPush ? '已开启胜败推送' : '已关闭胜败推送'); renderSandbox(); })
      .catch(e => { toast('失败：' + e.message); wp.disabled = false; });
  };
  $('sbSync').onclick = () => {
    toast('正在同步…');
    pPost('/sandbox/sync', { allianceId: S.sandbox.aid }, 120).then(() => { toast('同步完成'); renderSandbox(); })
      .catch(e => toast('同步失败：' + e.message));
  };
  if (!manualOnly) {
    $('sbPick').onchange = () => {
      const manual = $('sbPick').value === '__manual';
      // 用 hidden 属性开关：外层 .frm 的样式会覆盖 inline display，靠 style 收起不可靠
      $('sbName').hidden = !manual;
      if (manual) $('sbName').focus();
    };
  }
  $('sbAdd').onclick = () => {
    const sel = $('sbPick');
    const chosen = sel ? sel.value : '';
    const name = (chosen === '__manual' || !sel ? $('sbName').value : chosen).trim();
    if (!name) { toast(sel && chosen !== '__manual' ? '选个同盟' : '填个同盟名'); return; }
    pPost('/sandbox/allies', {
      allianceId: S.sandbox.aid, name: name,
      side: $('sbSide').value, relation: $('sbRel').value.trim(),
    }, 30).then(() => { toast('已加入'); renderSandbox(); }).catch(e => toast('失败：' + e.message));
  };
  document.querySelectorAll('[data-sbdel]').forEach(el => {
    el.onclick = () => {
      /* 【审计修复】WebView confirm() 恒 false —— 用页面内确认框 */
      var goDel = function () {
        pDel('/sandbox/allies/' + el.dataset.sbdel, null, 30).then(() => renderSandbox())
          .catch(e => toast('删除失败：' + e.message));
      };
      if (typeof dbmConfirm === 'function') dbmConfirm('从沙盘移除该同盟？', goDel);
      else if (confirm('从沙盘移除该同盟？')) goDel();
    };
  });

  pGet('/sandbox/frontline', { allianceId: S.sandbox.aid }, 40).then(fl => {
    const box = $('sbFront');
    if (!box) return;
    const rows = (fl && (fl.items || fl.rows)) || [];
    let h = '<div class="stats">' +
      statCard('交火点', num(fl && fl.total) || rows.length, '处') +
      statCard('攻占', num(fl && fl.conquered), '块') +
      statCard('失守', num(fl && fl.lost), '块') + '</div>';
    if (rows.length) {
      h += rows.slice(0, 60).map(r =>
        '<div class="trow"><div class="l"><span class="nm">' + esc(r.coord || r.widName || '') + '</span>' +
        (r.unionName ? '<span class="badge">' + esc(r.unionName) + '</span>' : '') + '</div>' +
        '<div class="r"><b>' + esc(r.state || r.kind || '') + '</b>' +
        (r.count != null ? '<span>' + num(r.count) + ' 次</span>' : '') + '</div></div>').join('');
    } else {
      h += '<div class="hint">今天还没有前线交火记录</div>';
    }
    box.innerHTML = h;
  }).catch(e => {
    const box = $('sbFront');
    if (box) box.innerHTML = '<div class="hint">前线数据获取失败：' + esc(e.message) + '</div>';
  });
}

function drawSandboxMap(tiles, allies, minX, minY, maxX, maxY) {
  const cv = $('sbMap');
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth || 340, h = 260;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  g.fillStyle = '#0c1017';
  g.fillRect(0, 0, w, h);

  const spanX = Math.max(1, maxX - minX), spanY = Math.max(1, maxY - minY);
  const pad = 8;
  const sx = v => pad + (v - minX) / spanX * (w - pad * 2);
  const sy = v => h - pad - (v - minY) / spanY * (h - pad * 2);

  // 网格
  g.strokeStyle = 'rgba(255,255,255,.06)';
  g.lineWidth = 1;
  for (let i = 0; i <= 6; i++) {
    const x = pad + i * (w - pad * 2) / 6;
    const y = pad + i * (h - pad * 2) / 6;
    g.beginPath(); g.moveTo(x, pad); g.lineTo(x, h - pad); g.stroke();
    g.beginPath(); g.moveTo(pad, y); g.lineTo(w - pad, y); g.stroke();
  }

  if (!tiles.length) {
    g.fillStyle = '#6b7280';
    g.font = '12px sans-serif';
    g.fillText('还没有地块数据 —— 点「同步战报」把战报里的坐标汇进沙盘', 12, h / 2);
    return;
  }
  const colorOf = name => {
    const a = allies.find(x => x.name === name);
    if (!a) return '#4b5563';
    return a.side === 'red' ? '#e74c3c' : '#3498db';
  };
  tiles.forEach(t => {
    const x = num(t.x), y = num(t.y);
    if (!x && !y) return;
    g.fillStyle = colorOf(t.unionName || t.alliance || '');
    g.globalAlpha = 0.85;
    g.fillRect(sx(x) - 2, sy(y) - 2, 4.5, 4.5);
  });
  g.globalAlpha = 1;
}

/* ---------------------------- 同盟任务 ---------------------------- */
/* 字段与 PC 端 desktop-client/pages/tasks.py、库表 alliance_tasks 完全一致：
   任务名称 title / 时间 task_time / 地点 place / 坐标 coord /
   分组 group_name / 指定人员 member_names / 备注 note
   （这张表没有「完成」状态，PC 端也没有，所以这里不做假的勾选态） */
S.tasks = { aid: 0, rows: [], edit: null };

function taskMembers(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(function (x) { return String(x).trim(); }).filter(Boolean);
  var s = String(raw).trim();
  if (s.charAt(0) === '[') {
    try { return JSON.parse(s).map(function (x) { return String(x).trim(); }).filter(Boolean); } catch (e) { }
  }
  return s.split(/[,，、]/).map(function (x) { return x.trim(); }).filter(Boolean);
}

function renderTasks() {
  $('view').innerHTML = '<div id="tkBody">' + loadingBox('读取任务…') + '</div>';
  ensureAid().then(function (aid) {
    S.tasks.aid = aid;
    return pGet('/alliances/' + aid + '/tasks', null, 30);
  }).then(function (d) {
    S.tasks.rows = Array.isArray(d) ? d : ((d && d.items) || []);
    drawTasks();
  }).catch(function (e) {
    var b = $('tkBody');
    if (b) b.innerHTML = errBox('读取失败：' + e.message);
  });
}

function taskFormHtml(r) {
  r = r || {};
  var v = function (k) { return esc(r[k] == null ? '' : String(r[k])); };
  return '<div class="card" id="tkForm">' +
    '<label>' + (r.id ? '编辑任务 #' + r.id : '新建任务') + '</label>' +
    '<div class="fi"><label>任务名称 *</label><input id="tkTitle" value="' + v('title') + '" placeholder="如：晚上八点集火打城" /></div>' +
    '<div class="fi"><label>时间 *（格式 2026-10-28 20:00）</label><input id="tkTime" value="' + v('task_time') + '" placeholder="2026-10-28 20:00" /></div>' +
    '<div class="frm">' +
    '<div class="fi"><label>地点</label><input id="tkPlace" value="' + v('place') + '" placeholder="如：洛阳" /></div>' +
    '<div class="fi"><label>坐标</label><input id="tkCoord" value="' + v('coord') + '" placeholder="591,11" /></div>' +
    '</div>' +
    '<div class="fi"><label>分组（多个用、分隔）</label><input id="tkGroup" value="' + v('group_name') + '" /></div>' +
    '<div class="fi"><label>指定人员（多个用、分隔）</label><input id="tkWho" value="' + esc(taskMembers(r.member_names).join('、')) + '" /></div>' +
    '<div class="fi"><label>备注</label><input id="tkNote" value="' + v('note') + '" /></div>' +
    '<div class="row" style="gap:8px"><button class="mini" id="tkCancel">取消</button><span style="flex:1"></span>' +
    '<button class="mini" id="tkSave" style="border-color:var(--brand);color:var(--brand)">保存</button></div>' +
    '</div>';
}

function drawTasks() {
  var t = S.tasks;
  var rows = t.rows;
  $('view').innerHTML =
    (t.edit !== null ? taskFormHtml(t.edit) : '') +
    '<div class="row" style="margin-bottom:8px"><div class="subt" style="margin:0">同盟任务 ' + rows.length + ' 条</div>' +
    '<span style="flex:1"></span>' +
    (t.edit === null ? '<button class="mini" id="tkNew">+ 新建</button>' : '') + '</div>' +
    (rows.length ? rows.map(function (r) {
      var who = taskMembers(r.member_names);
      var meta = [];
      if (r.task_time) meta.push('时间 ' + esc(r.task_time));
      if (r.place) meta.push('地点 ' + esc(r.place));
      if (r.coord) meta.push('坐标 ' + esc(r.coord));
      return '<div class="card tight">' +
        '<div class="row"><span style="font-size:14px;font-weight:600">' + esc(r.title || '—') + '</span>' +
        '<span style="flex:1"></span>' +
        '<button class="mini" data-tkedit="' + r.id + '">改</button>' +
        '<button class="mini" data-tkdel="' + r.id + '" style="border-color:var(--brand2);color:var(--brand2)">删</button></div>' +
        '<div class="meta">' + (meta.length ? meta.join('　') : '未填时间') + '</div>' +
        (r.group_name ? '<div class="meta">分组 ' + esc(r.group_name) + '</div>' : '') +
        (who.length ? '<div class="meta">人员 ' + esc(who.join('、')) + '</div>' : '') +
        (r.note ? '<div class="meta">备注 ' + esc(r.note) + '</div>' : '') +
        '</div>';
    }).join('') : (t.edit === null ? '<div class="empty">还没有任务</div>' : ''));

  var btnNew = $('tkNew');
  if (btnNew) btnNew.onclick = function () { S.tasks.edit = {}; drawTasks(); };

  var btnCancel = $('tkCancel');
  if (btnCancel) btnCancel.onclick = function () { S.tasks.edit = null; drawTasks(); };

  var btnSave = $('tkSave');
  if (btnSave) btnSave.onclick = function () {
    var cur = S.tasks.edit || {};
    var title = $('tkTitle').value.trim();
    var tm = $('tkTime').value.trim().replace('T', ' ');
    if (!title) { toast('请填任务名称'); return; }
    if (!tm) { toast('请填时间'); return; }
    var body = {
      title: title,
      taskTime: tm,
      place: $('tkPlace').value.trim(),
      coord: $('tkCoord').value.trim(),
      groupName: $('tkGroup').value.trim(),
      memberNames: taskMembers($('tkWho').value),
      note: $('tkNote').value.trim()
    };
    var job = cur.id
      ? pPut('/tasks/' + cur.id, body, 30)
      : pPost('/alliances/' + S.tasks.aid + '/tasks', body, 30);
    btnSave.disabled = true;
    job.then(function () { toast(cur.id ? '已保存' : '已新建'); S.tasks.edit = null; renderTasks(); })
      .catch(function (e) { btnSave.disabled = false; toast('保存失败：' + e.message); });
  };

  document.querySelectorAll('[data-tkedit]').forEach(function (el) {
    el.onclick = function () {
      var id = Number(el.dataset.tkedit);
      var row = S.tasks.rows.filter(function (r) { return Number(r.id) === id; })[0] || {};
      S.tasks.edit = row; drawTasks();
    };
  });
  document.querySelectorAll('[data-tkdel]').forEach(function (el) {
    el.onclick = function () {
      /* 【审计修复】WebView confirm() 恒 false —— 用页面内确认框 */
      var goDel = function () {
        pDel('/tasks/' + el.dataset.tkdel, null, 30).then(function () { toast('已删除'); renderTasks(); })
          .catch(function (e) { toast('删除失败：' + e.message); });
      };
      if (typeof dbmConfirm === 'function') dbmConfirm('删除这条任务？', goDel);
      else if (confirm('删除这条任务？')) goDel();
    };
  });
}

/* ---------------------------- 同盟管理 ---------------------------- */
S.alliance = { aid: 0, tab: 'groups', groups: [], roster: [], apps: [], contrib: null, vis: null, season: null };

const ALLIANCE_TABS = [
  ['groups', '分组'], ['offices', '官职'], ['contrib', '贡献'], ['vis', '可见性'],
  ['apps', '入盟申请'], ['season', '赛季'], ['merge', '合并'], ['team', '团队数据'],
];

/* 同盟管理未绑盟时的落地卡：就地给「绑定同盟」入口，不再只甩一句「去网页端」
   绑定规则与网页端「个人资料 → 绑定同盟」完全一致（见 app.html 的 openBindSheet） */
function allianceBindBoxHtml() {
  return '<div class="card"><div class="row"><b>还没有绑定同盟</b></div>' +
    '<div class="meta">同盟管理里的分组、贡献、官职、合并，都跟「当前同盟」走。' +
    '绑定同盟就是<b>加入或建立同盟</b>：网站里有这个同盟就直接加入，没有就以你为建立者新建并当场生成同盟号。</div>' +
    '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">' +
    '<button class="mini" id="alBindNow" style="background:var(--brand);color:#0e2b21;border-color:var(--brand);font-weight:700;padding:9px 14px">立即绑定同盟</button>' +
    '<button class="mini" id="alBindCode" style="padding:9px 14px">凭同盟号申请加入</button>' +
    '</div></div>';
}
function bindAllianceBox(root) {
  const r = root || document;
  const b = r.querySelector('#alBindNow');
  if (b) b.onclick = function () { openBindSheet(function () { try { renderAlliance(); } catch (e) {} }); };
  const c = r.querySelector('#alBindCode');
  if (c) c.onclick = function () { openAllianceSheet(function () { try { renderAlliance(); } catch (e) {} }); };
}

function renderAlliance() {
  const a = S.alliance;
  // 已知没绑盟（client/features 已经拿到且没有同盟）：直接给绑定入口，别让六个 tab 全是死胡同
  const cf = (typeof CF !== 'undefined') ? CF : null;
  if (cf && !(cf.allianceId || cf.allianceName)) {
    $('view').innerHTML = allianceBindBoxHtml();
    bindAllianceBox($('view'));
    return;
  }
  $('view').innerHTML =
    '<div class="alliance-mini" style="display:flex;gap:8px;margin-bottom:8px;flex-wrap:wrap">' +
      '<button class="mini" data-al="bind" style="padding:6px 11px">绑定新同盟</button>' +
      '<button class="mini" data-al="join" style="padding:6px 11px">凭同盟号加入</button>' +
      '<button class="mini" data-al="attend" style="padding:6px 11px">一键考勤 →</button>' +
    '</div>' +
    '<div class="subtabs">' + ALLIANCE_TABS.map(([k, n]) =>
      '<button data-atab="' + k + '" class="' + (a.tab === k ? 'active' : '') + '">' + n + '</button>').join('') +
    '</div><div id="alBody">' + loadingBox('读取同盟数据…') + '</div>';
  const bBind = document.querySelector('[data-al="bind"]');
  if (bBind) bBind.onclick = () => openBindSheet(() => { try { renderAlliance(); } catch (e) {} });
  const bJoin = document.querySelector('[data-al="join"]');
  if (bJoin) bJoin.onclick = () => openAllianceSheet(() => { try { renderAlliance(); } catch (e) {} });
  const bAttend = document.querySelector('[data-al="attend"]');
  if (bAttend) bAttend.onclick = () => { try { setView('attend'); } catch (e) { toast('考勤页打开失败'); } };
  document.querySelectorAll('[data-atab]').forEach(el => {
    el.onclick = () => { S.alliance.tab = el.dataset.atab; renderAlliance(); };
  });
  ensureAid().then(aid => {
    S.alliance.aid = aid;
    const tab = S.alliance.tab;
    if (tab === 'groups') {
      return Promise.all([pGet('/alliances/' + aid + '/groups').catch(() => []),
      pGet('/alliances/' + aid + '/roster').catch(() => ({ members: [] }))])
        .then(([g, r]) => ({ kind: 'groups', g, r }));
    }
    if (tab === 'contrib') {
      return pGet('/alliances/' + aid + '/contribution').then(d => ({ kind: 'contrib', d }));
    }
    if (tab === 'vis') {
      return pGet('/alliances/' + aid + '/visibility').then(d => ({ kind: 'vis', d }));
    }
    if (tab === 'apps') {
      return pGet('/alliances/' + aid + '/applications', { status: 'pending' }).then(d => ({ kind: 'apps', d }));
    }
    if (tab === 'season') {
      return pGet('/alliances/' + aid + '/season-settings').then(d => ({ kind: 'season', d }));
    }
    /* 官职管理：与网页端 allianceTool「官职」同接口（members + rank 更新） */
    if (tab === 'offices') {
      return pGet('/alliances/' + aid + '/members', { pageSize: 500 }, 40).catch(() => pGet('/alliances/' + aid + '/members', null, 40))
        .then(d => ({ kind: 'offices', d }));
    }
    /* 团队数据：数据管理员 + 抓取状态 + 数据新鲜度（与网页端「团队数据」一致） */
    if (tab === 'team') {
      return Promise.all([
        pGet('/alliances/' + aid + '/data-manager', null, 40).catch(() => null),
        pGet('/alliances/' + aid + '/data-freshness', null, 40).catch(() => null),
      ]).then(([mgr, fresh]) => ({ kind: 'team', mgr, fresh }));
    }
    return pGet('/alliances/' + aid + '/merge').then(d => ({ kind: 'merge', d }));
  }).then(r => {
    drawAllianceTab(r);
  }).catch(e => {
    const b = $('alBody');
    if (!b) return;
    const msg = String((e && e.message) || e);
    // ensureAid 报「还没有同盟」时就地换成绑定入口（和网页端同一套绑定流程）
    if (/还没有同盟|未加入同盟|no alliance/i.test(msg)) {
      b.innerHTML = allianceBindBoxHtml();
      bindAllianceBox(b);
      return;
    }
    b.innerHTML = errBox('读取失败：' + msg);
  });
}

function drawAllianceTab(r) {
  const box = $('alBody');
  if (!box) return;
  const aid = S.alliance.aid;

  if (r.kind === 'groups') {
    const gs = Array.isArray(r.g) ? r.g : (r.g && r.g.groups) || [];
    const members = (r.r && (r.r.members || r.r.content)) || [];
    box.innerHTML = '<div class="card"><label>新建分组</label>' +
      '<input id="alGName" placeholder="分组名" /><button class="bigbtn ghost" id="alGAdd" style="margin-bottom:0">创建</button></div>' +
      '<div class="hint">分组 ' + gs.length + ' 个 · 成员 ' + members.length + ' 人</div>' +
      (gs.length ? gs.map(g => '<div class="card tight"><div class="row">' +
        '<b style="font-size:13px">' + esc(g.name || '') + '</b>' +
        '<span class="badge">' + num((g.members || g.names || []).length) + ' 人</span>' +
        '<span style="flex:1"></span>' +
        '<button class="mini" data-gdel="' + num(g.id) + '" style="border-color:var(--brand2);color:var(--brand2)">删除</button></div>' +
        (g.note ? '<div class="meta">' + esc(g.note) + '</div>' : '') +
        '<div class="tags">' + (g.members || g.names || []).slice(0, 40).map(n =>
          '<span class="tag">' + esc(typeof n === 'string' ? n : (n.name || '')) + '</span>').join('') + '</div>' +
        '</div>').join('') : '<div class="empty">还没有分组</div>');
    $('alGAdd').onclick = () => {
      const name = $('alGName').value.trim();
      if (!name) { toast('填个分组名'); return; }
      pPost('/alliances/' + aid + '/groups', { name: name, note: '' }, 30)
        .then(() => { toast('已创建'); renderAlliance(); }).catch(e => toast('失败：' + e.message));
    };
    document.querySelectorAll('[data-gdel]').forEach(el => {
      el.onclick = () => {
        /* 【审计修复】WebView confirm() 恒 false —— 用页面内确认框 */
        var goDel = function () {
          pDel('/alliances/' + aid + '/groups/' + el.dataset.gdel, null, 30)
            .then(() => renderAlliance()).catch(e => toast('失败：' + e.message));
        };
        if (typeof dbmConfirm === 'function') dbmConfirm('删除该分组？', goDel);
        else if (confirm('删除该分组？')) goDel();
      };
    });
    return;
  }

  if (r.kind === 'contrib') {
    const d = r.d || {};
    const flip = d.flipScore == null ? '' : d.flipScore;
    const wu = d.wuScore == null ? '' : d.wuScore;
    const rows = d.items || d.rows || [];
    box.innerHTML = '<div class="card"><div class="frm">' +
      '<div class="fi"><label>翻地分</label><input id="alFlip" value="' + esc(flip) + '" /></div>' +
      '<div class="fi"><label>武勋分</label><input id="alWu" value="' + esc(wu) + '" /></div></div>' +
      '<button class="bigbtn ghost" id="alSave" style="margin-bottom:0">保存系数</button></div>' +
      '<div class="hint">贡献 = 翻地 × 翻地分 + 武勋 × 武勋分（口径与网页端一致）</div>' +
      (rows.length ? rows.map(x => '<div class="trow"><div class="l"><span class="nm">' + esc(x.name || '') + '</span>' +
        (x.group ? '<span class="badge">' + esc(x.group) + '</span>' : '') + '</div>' +
        '<div class="r"><span>翻地 <b>' + fmtN(x.flipped) + '</b></span>' +
        '<span>武勋 <b>' + fmtN(x.weekWu) + '</b></span>' +
        '<span style="color:var(--brand)">' + fmtN(x.score) + '</span></div></div>').join('')
        : '<div class="hint">暂无贡献数据</div>');
    $('alSave').onclick = () => {
      pPut('/alliances/' + aid + '/contribution', {
        flipScore: num($('alFlip').value), wuScore: num($('alWu').value),
      }, 30).then(() => { toast('已保存'); renderAlliance(); }).catch(e => toast('失败：' + e.message));
    };
    return;
  }

  if (r.kind === 'vis') {
    const d = r.d || {};
    const items = d.items || d.members || [];
    box.innerHTML = '<div class="hint">控制成员数据对其他同盟是否可见（与网页端同一份配置）</div>' +
      (items.length ? items.map(x => '<div class="card tight"><div class="row">' +
        '<b style="font-size:12.5px">' + esc(x.name || '') + '</b><span style="flex:1"></span>' +
        '<span class="chip' + (x.visible !== false ? ' on' : '') + '" data-vis="' + esc(x.name || '') + '">' +
        (x.visible !== false ? '可见' : '隐藏') + '</span></div></div>').join('')
        : '<div class="empty">没有可配置的成员</div>');
    document.querySelectorAll('[data-vis]').forEach(el => {
      el.onclick = () => {
        const name = el.dataset.vis;
        const cur = el.classList.contains('on');
        const mapping = {};
        mapping[name] = !cur;
        pPut('/alliances/' + aid + '/visibility', mapping, 30)
          .then(() => renderAlliance()).catch(e => toast('失败：' + e.message));
      };
    });
    return;
  }

  if (r.kind === 'apps') {
    const arr = Array.isArray(r.d) ? r.d : (r.d && r.d.items) || [];
    box.innerHTML = '<div class="hint">待审批 ' + arr.length + ' 条</div>' +
      (arr.length ? arr.map(x => '<div class="card tight"><div class="row">' +
        '<b style="font-size:13px">' + esc(x.name || x.roleName || '') + '</b>' +
        '<span style="flex:1"></span>' +
        '<button class="mini" data-appa="' + num(x.id) + '" style="border-color:var(--win);color:var(--win)">通过</button>' +
        '<button class="mini" data-appr="' + num(x.id) + '" style="border-color:var(--brand2);color:var(--brand2)">拒绝</button>' +
        '</div><div class="meta">' + esc(x.timeStr || x.createdAt || '') +
        (x.message ? '　' + esc(x.message) : '') + '</div></div>').join('')
        : '<div class="empty">没有待审批申请</div>');
    document.querySelectorAll('[data-appa],[data-appr]').forEach(el => {
      el.onclick = () => {
        const id = el.dataset.appa || el.dataset.appr;
        const ok = !!el.dataset.appa;
        pPost('/alliances/' + aid + '/applications/' + id, { action: ok ? 'approve' : 'reject' }, 30)
          .then(() => { toast(ok ? '已通过' : '已拒绝'); renderAlliance(); })
          .catch(e => toast('失败：' + e.message));
      };
    });
    return;
  }

  if (r.kind === 'season') {
    const d = r.d || {};
    box.innerHTML = '<div class="card">' +
      kv('赛季开始日', esc(d.seasonStart || d.startDate || '—')) +
      kv('武勋更新时间', esc(d.wuUpdate || d.wuTime || '—')) +
      '</div><div class="card"><label>赛季开始日（YYYY-MM-DD）</label>' +
      '<input id="alStart" value="' + esc(d.seasonStart || d.startDate || '') + '" />' +
      '<button class="bigbtn ghost" id="alStartSave" style="margin-bottom:0">保存</button></div>';
    $('alStartSave').onclick = () => {
      pPut('/alliances/' + aid + '/season-start', { date: $('alStart').value.trim() }, 30)
        .then(() => { toast('已保存'); renderAlliance(); }).catch(e => toast('失败：' + e.message));
    };
    return;
  }

  /* 官职管理：与网页端 allianceTool「官职」同接口 */
  if (r.kind === 'offices') {
    const RANKS = ['君主', '盟主', '丞相', '副盟主', '太尉', '司徒', '司空', '车骑将军', '卫将军',
      '左将军', '右将军', '前将军', '后将军', '太常', '光禄勋', '卫尉', '庭尉', '大司农', '少府',
      '指挥', '官员', '团长', '团代表', '成员'];
    const members = (r.d && (r.d.members || r.d.content || r.d.rows)) || (Array.isArray(r.d) ? r.d : []);
    box.innerHTML = '<div class="hint">点成员设置官职与分组；名单与网页端「成员审批 → 官职管理」同一份</div>' +
      (members.length ? members.map(m => {
        const mid = num(m.id || m.memberId);
        return '<div class="trow"><div class="l"><span class="nm">' + esc(m.name || m.memberName || '-') + '</span>' +
          (m.group ? '<span class="tag">' + esc(m.group) + '</span>' : '') +
          (m.rank ? '<span class="badge gold">' + esc(m.rank) + '</span>' : '') + '</div>' +
          '<div class="r"><span class="mini" data-setrank="' + mid + '" data-curname="' + esc(m.name || '') + '" style="font-size:10px">设官职</span></div></div>';
      }).join('') : '<div class="empty">还没有站内成员记录，先让成员注册并绑定同盟</div>');
    document.querySelectorAll('[data-setrank]').forEach(el => {
      el.onclick = () => {
        const cur = members.find(m => num(m.id || m.memberId) === num(el.dataset.setrank)) || {};
        const pick = prompt('官职（可选：' + RANKS.slice(0, 8).join('/') + ' 等）\n当前：' + (cur.rank || '未任命') + '，输入「无」清除：', cur.rank || '成员');
        if (pick === null) return;
        const rank = pick.trim() === '无' ? '' : pick.trim();
        pPut('/alliances/' + aid + '/members/' + el.dataset.setrank + '/rank', { rank: rank, group: cur.group || '' }, 30)
          .then(() => { toast('已更新官职'); renderAlliance(); }).catch(e => toast('失败：' + e.message));
      };
    });
    return;
  }

  /* 团队数据：数据管理员、抓取状态、数据新鲜度 */
  if (r.kind === 'team') {
    const mgr = r.mgr || {};
    const m = mgr.manager || mgr || {};
    const fresh = r.fresh || {};
    const cap = m.capture || {};
    box.innerHTML =
      '<div class="card"><b style="font-size:13.5px">数据管理员</b>' +
      '<div class="meta">名单 <b>' + esc(m.roster || m.rosterName || '—') + '</b> · 战报 <b>' + esc(m.battle || m.battleName || '—') + '</b></div>' +
      '<div class="meta">抓取端' + (cap.online ? ' <b style="color:var(--winInk,#2e7d32)">在线</b>' : ' <span style="color:#c62828">离线</span>') +
      (cap.lastSeen ? ' · 最后心跳 ' + esc(String(cap.lastSeen).slice(0, 16)) : '') + '</div></div>' +
      '<div class="card"><b style="font-size:13.5px">数据新鲜度</b>' +
      (fresh && Object.keys(fresh).length
        ? Object.keys(fresh).map(k => {
          const v = fresh[k] || {};
          return '<div class="kv"><span>' + esc(k) + '</span><b>' + esc(String(v.lastTime || v.updatedAt || v.time || '—').slice(0, 16)) +
            (v.count != null ? ' · ' + num(v.count) + ' 条' : '') + '</b></div>';
        }).join('')
        : '<div class="hint">暂无新鲜度数据</div>') + '</div>';
    return;
  }

  // merge
  const d = r.d || {};
  const subs = d.subs || d.subAlliances || [];
  box.innerHTML = '<div class="hint">把子盟并入当前同盟视图，统计时合并计算</div>' +
    (subs.length ? subs.map(x => '<div class="trow"><div class="l"><span class="nm">' + esc(x.name || '') + '</span></div>' +
      '<div class="r"><span class="mini" data-mdel="' + num(x.id) + '">移除</span></div></div>').join('')
      : '<div class="empty">还没有并入子盟</div>');
  document.querySelectorAll('[data-mdel]').forEach(el => {
    el.onclick = () => {
      /* 【审计修复】WebView confirm() 恒 false —— 用页面内确认框 */
      var goDel = function () {
        pDel('/alliances/' + aid + '/merge/' + el.dataset.mdel, null, 30)
          .then(() => renderAlliance()).catch(e => toast('失败：' + e.message));
      };
      if (typeof dbmConfirm === 'function') dbmConfirm('从合并视图移除该子盟？', goDel);
      else if (confirm('从合并视图移除该子盟？')) goDel();
    };
  });
}

/* ---------------------------- 数据管理 ---------------------------- */
function renderDataPage() {
  let counts = {};
  try { counts = statsMap(); } catch (e) { }
  const localMode = appMode() === 'local';
  const localRows = Object.keys(counts).map(k =>
    '<div class="kv"><span>' + esc(TYPE_LABEL[k] || k) + '</span><b>' + counts[k] + '</b></div>').join('')
    || '<div class="meta">本机还没有抓到数据</div>';

  $('view').innerHTML =
    '<div class="subt">本机已获取数据</div><div class="card tight">' + localRows + '</div>' +
    '<button class="bigbtn ghost" id="dtExp">导出本机数据为 JSON</button>' +
    (localMode ? '' : '<button class="bigbtn ghost" id="dtSync">重新上报到服务器</button>') +
    '<button class="bigbtn stop" id="dtClear">清空本机数据</button>' +
    (localMode
      ? '<div class="subt">数据库</div><div class="hint">整库导出/导入在「设置 → 本机数据」里。' +
        '这里清空的只是数据获取队列，不影响已经入库的战报、成员、推演数据。</div>'
      : '<div class="subt">服务器下载</div><div id="dtDl">' + loadingBox('读取下载列表…') + '</div>');

  $('dtExp').onclick = () => {
    try {
      const r = JSON.parse(STZB.exportData());
      toast(r.ok ? ('已导出 ' + r.rows + ' 条到 ' + r.path) : (r.msg || '导出失败'));
    } catch (e) { toast('导出失败'); }
  };
  if ($('dtSync')) {
    $('dtSync').onclick = () => {
      try {
        const r = JSON.parse(STZB.syncNow());
        toast(r.ok ? '已加入重传队列' : (r.msg || '重传失败'));
      } catch (e) { toast('重传失败'); }
    };
  }
  $('dtClear').onclick = () => {
    /* WebView 没接 WebChromeClient，原生 confirm() 恒为 false（点了等于没反应） */
    var goClear = function () { STZB.clearLocal(); toast('已清空'); renderDataPage(); };
    if (typeof dbmConfirm === 'function') dbmConfirm('确定清空本机全部已捕获数据？不可恢复。', goClear);
    else if (confirm('确定清空本机全部已捕获数据？不可恢复。')) goClear();
  };
  if (localMode) return;
  if (!cfgReady()) { $('dtDl').innerHTML = '<div class="hint">未配置后端，无法读取下载列表</div>'; return; }
  pGet('/downloads', null, 30).then(d => {
    const box = $('dtDl');
    if (!box) return;
    const items = (d && (d.items || d.list)) || [];
    box.innerHTML = items.length ? items.map(x =>
      '<div class="trow"><div class="l"><span class="nm">' + esc(x.name || x.title || '') + '</span>' +
      (x.version ? '<span class="badge">' + esc(x.version) + '</span>' : '') + '</div>' +
      '<div class="r"><span>' + esc(x.sizeText || x.size || '') + '</span>' +
      (x.url ? '<a href="' + esc(x.url) + '" style="color:var(--brand)">下载</a>' : '') + '</div></div>').join('')
      : '<div class="hint">服务器没有提供下载项</div>';
  }).catch(e => {
    const box = $('dtDl');
    if (box) box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
  });
}

/* ---------------------------- 论坛 ---------------------------- */
S.forum = { cat: '', kw: '', detail: null };

function renderForum() {
  const f = S.forum;
  $('view').innerHTML =
    '<div class="card"><input id="fmKw" placeholder="搜索标题 / 内容" value="' + esc(f.kw) + '" />' +
    '<div class="row" style="margin-top:6px">' +
    '<span class="chip' + (f.cat === '' ? ' on' : '') + '" data-fcat="">全部</span>' +
    ['公告', '攻略', '交流', '提问'].map(c =>
      '<span class="chip' + (f.cat === c ? ' on' : '') + '" data-fcat="' + esc(c) + '">' + esc(c) + '</span>').join('') +
    '<span style="flex:1"></span><button class="mini" id="fmNew">发帖</button></div></div>' +
    '<div id="fmBody">' + loadingBox('读取帖子…') + '</div>';

  $('fmKw').oninput = e => { S.forum.kw = e.target.value; };
  document.querySelectorAll('[data-fcat]').forEach(el => {
    el.onclick = () => { S.forum.cat = el.dataset.fcat || ''; S.forum.detail = null; renderForum(); };
  });
  $('fmNew').onclick = forumNewPost;
  if (S.forum.detail) { loadForumDetail(S.forum.detail); return; }
  pGet('/forum/posts', { category: S.forum.cat, keyword: S.forum.kw }, 30).then(d => {
    const arr = Array.isArray(d) ? d : (d && d.items) || [];
    const box = $('fmBody');
    if (!box) return;
    box.innerHTML = arr.length ? arr.map(x =>
      '<div class="card tight" data-fid="' + num(x.id) + '" style="cursor:pointer">' +
      '<div class="row"><b style="font-size:13px">' + esc(x.title || '') + '</b>' +
      (x.category ? '<span class="badge info">' + esc(x.category) + '</span>' : '') +
      '<span style="flex:1"></span><span class="sub2">' + esc(x.author || x.userName || '') + '</span></div>' +
      '<div class="meta">' + esc(String(x.content || '').slice(0, 70)) + '</div>' +
      '<div class="meta">' + esc(x.timeStr || x.createdAt || '') + '　回复 ' + num(x.replies || x.replyCount) + '　浏览 ' + num(x.views) + '</div>' +
      '</div>').join('') : '<div class="empty">还没有帖子</div>';
    box.querySelectorAll('[data-fid]').forEach(el => {
      el.onclick = () => { S.forum.detail = num(el.dataset.fid); renderForum(); };
    });
  }).catch(e => {
    const box = $('fmBody');
    if (box) box.innerHTML = errBox('读取失败：' + e.message);
  });
}

function loadForumDetail(pid) {
  const box = $('fmBody');
  if (box) box.innerHTML = loadingBox('读取帖子…');
  pGet('/forum/posts/' + pid, null, 30).then(d => {
    const p = (d && (d.post || d)) || {};
    const reps = (d && d.replies) || p.replies || [];
    const el = $('fmBody');
    if (!el) return;
    el.innerHTML = '<button class="mini" id="fmBack">← 返回列表</button>' +
      '<div class="card" style="margin-top:8px"><b style="font-size:14px">' + esc(p.title || '') + '</b>' +
      '<div class="meta">' + esc(p.author || p.userName || '') + '　' + esc(p.timeStr || p.createdAt || '') + '</div>' +
      '<div class="meta" style="white-space:pre-wrap;margin-top:8px;color:var(--text)">' + esc(p.content || '') + '</div></div>' +
      '<div class="subt">回复<span class="num">' + reps.length + '</span></div>' +
      (reps.length ? reps.map(r => '<div class="card tight"><div class="row"><b style="font-size:12px">' +
        esc(r.author || r.userName || '') + '</b><span style="flex:1"></span>' +
        '<span class="sub2">' + esc(r.timeStr || r.createdAt || '') + '</span></div>' +
        '<div class="meta" style="color:var(--text)">' + esc(r.content || '') + '</div></div>').join('')
        : '<div class="hint">还没有回复</div>') +
      '<div class="card"><label>回复</label><input id="fmReply" placeholder="说点什么…" />' +
      '<button class="bigbtn ghost" id="fmSend" style="margin-bottom:0">发送</button></div>';
    $('fmBack').onclick = () => { S.forum.detail = null; renderForum(); };
    $('fmSend').onclick = () => {
      const txt = $('fmReply').value.trim();
      if (!txt) { toast('写点内容'); return; }
      pPost('/forum/posts/' + pid + '/replies', { content: txt }, 30)
        .then(() => { toast('已回复'); loadForumDetail(pid); })
        .catch(e => toast('回复失败：' + e.message));
    };
  }).catch(e => {
    const el = $('fmBody');
    if (el) el.innerHTML = errBox('读取失败：' + e.message);
  });
}

function forumNewPost() {
  const mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 80;
  mask.innerHTML = '<div style="position:fixed;left:0;right:0;bottom:0;top:18vh;background:var(--surface);' +
    'border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);padding:14px;z-index:81;overflow:auto">' +
    '<div class="row"><b>发新帖</b><span style="flex:1"></span><button class="mini" data-x="1">关闭</button></div>' +
    '<label>分类</label><select id="npCat">' +
    ['交流', '攻略', '提问', '公告'].map(c => '<option>' + c + '</option>').join('') + '</select>' +
    '<label>标题</label><input id="npTitle" />' +
    '<label>内容</label><textarea id="npBody" rows="6" style="width:100%;padding:9px;border-radius:10px;border:1px solid var(--line);background:var(--surface2);color:var(--text);font-size:14px"></textarea>' +
    '<label>联系方式（可空）</label><input id="npContact" />' +
    '<button class="bigbtn start" id="npSend">发布</button></div>';
  document.body.appendChild(mask);
  const close = () => { try { document.body.removeChild(mask); } catch (e) { } };
  mask.querySelector('[data-x]').onclick = close;
  mask.querySelector('#npSend').onclick = () => {
    const title = mask.querySelector('#npTitle').value.trim();
    const body = mask.querySelector('#npBody').value.trim();
    if (!title || !body) { toast('标题和内容都要填'); return; }
    pPost('/forum/posts', {
      category: mask.querySelector('#npCat').value,
      title: title, content: body,
      contact: mask.querySelector('#npContact').value.trim(),
    }, 30).then(() => { close(); toast('已发布'); S.forum.detail = null; renderForum(); })
      .catch(e => toast('发布失败：' + e.message));
  };
}

/* ---------------------------- 反馈 ---------------------------- */
function renderFeedback() {
  const kinds = ['功能建议', '数据问题', '数据获取问题', '其他'];
  $('view').innerHTML =
    '<div class="card"><label>类型</label><select id="fbKind">' +
    kinds.map(k => '<option>' + k + '</option>').join('') + '</select>' +
    '<label>内容</label><textarea id="fbTxt" rows="5" style="width:100%;padding:9px;border-radius:10px;border:1px solid var(--line);background:var(--surface2);color:var(--text);font-size:14px" placeholder="描述你遇到的问题或建议…"></textarea>' +
    '<button class="bigbtn start" id="fbSend">提交反馈</button></div>' +
    '<div class="subt">我的反馈</div><div id="fbList">' + loadingBox('读取…') + '</div>';

  $('fbSend').onclick = () => {
    const txt = $('fbTxt').value.trim();
    if (!txt) { toast('写点内容'); return; }
    pPost('/feedback', { kind: $('fbKind').value, content: txt }, 30)
      .then(() => { toast('已提交'); $('fbTxt').value = ''; loadFeedbackList(); })
      .catch(e => toast('提交失败：' + e.message));
  };
  loadFeedbackList();
}

function loadFeedbackList() {
  pGet('/feedback', null, 30).then(d => {
    const arr = Array.isArray(d) ? d : (d && d.items) || [];
    const box = $('fbList');
    if (!box) return;
    box.innerHTML = arr.length ? arr.map(x => '<div class="card tight">' +
      '<div class="row"><span class="badge info">' + esc(x.kind || '') + '</span>' +
      '<span class="badge ' + (x.status === '已处理' ? 'win' : '') + '">' + esc(x.status || '待处理') + '</span>' +
      '<span style="flex:1"></span><span class="sub2">' + esc(x.timeStr || x.createdAt || '') + '</span></div>' +
      '<div class="meta" style="color:var(--text)">' + esc(x.content || '') + '</div>' +
      (x.reply ? '<div class="meta" style="color:var(--brand)">回复：' + esc(x.reply) + '</div>' : '') +
      '</div>').join('') : '<div class="hint">还没有提交过反馈</div>';
  }).catch(e => {
    const box = $('fbList');
    if (box) box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
  });
}

/* ---------------------------- 会员订阅 · 应用内支付 ----------------------------
 * 与网页端 /pay/* 完全同一套接口，只是把「下单 → 收款码 → 轮询 → 申报」做进 App 内，
 * 不用再跳浏览器。站点模式 pGet/pPost 直连生产；单机内核走本地 brain 的同一路由。
 */
let paySheetTimer = null;
function closePaySheet() {
  if (paySheetTimer) { clearInterval(paySheetTimer); paySheetTimer = null; }
  const mask = $('stzbPaySheet'); if (mask) mask.remove();
}
/* 订阅第一步：先弹固定5位订阅ID，提醒付款备注；用户确认后才真正下单。
   全部用 Promise 链 + DOM onclick，兼容旧 WebView。 */
function showSubIdConfirm(sid, onOk) {
  const old = $('stzbSubIdSheet'); if (old) old.remove();
  const mask = document.createElement('div');
  mask.id = 'stzbSubIdSheet';
  mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:100000;display:flex;align-items:center;justify-content:center;padding:14px';
  mask.innerHTML = '<div style="background:var(--card,#fff);color:var(--text,#222);border-radius:12px;width:100%;max-width:360px;max-height:88vh;overflow:auto;padding:16px;box-sizing:border-box">' +
    '<div style="display:flex;align-items:center;justify-content:center;position:relative;font-weight:700;font-size:15px;margin-bottom:10px">订阅确认 · 先记下订阅ID' +
      '<span id="sidSheetX" style="position:absolute;right:0;top:-2px;font-size:22px;line-height:1;cursor:pointer">×</span></div>' +
    '<div style="text-align:center;background:#eef7f2;border:1px dashed #9bbda9;border-radius:10px;padding:14px 8px">' +
      '<div style="font-size:12px;color:#666">你的固定订阅ID（5位）</div>' +
      '<div style="font-size:40px;font-weight:800;letter-spacing:8px;color:#0a6b4a;font-family:ui-monospace,Menlo,Consolas,monospace;margin:4px 0">' + esc(sid) + '</div>' +
      '<div style="font-size:11px;color:#666">长期固定，站长凭它把付款对到你本人</div></div>' +
    '<div style="font-size:12.5px;line-height:2;margin-top:12px">' +
      '<div><b style="display:inline-flex;width:20px;height:20px;align-items:center;justify-content:center;background:var(--brand,#1b7a5a);color:#fff;border-radius:50%;font-size:11px;margin-right:8px">1</b>记住上面的 5 位数字</div>' +
      '<div><b style="display:inline-flex;width:20px;height:20px;align-items:center;justify-content:center;background:var(--brand,#1b7a5a);color:#fff;border-radius:50%;font-size:11px;margin-right:8px">2</b>按页面显示的<b>专属金额</b>付款</div>' +
      '<div><b style="display:inline-flex;width:20px;height:20px;align-items:center;justify-content:center;background:var(--brand,#1b7a5a);color:#fff;border-radius:50%;font-size:11px;margin-right:8px">3</b>付款<b>备注里只填这 5 位数字</b></div></div>' +
    '<div style="font-size:12px;color:#c0392b;font-weight:700;margin-top:8px">⚠ 没备注订阅ID，站长就无法判断是谁付的钱，会员可能开不了。</div>' +
    '<div style="display:flex;gap:8px;margin-top:14px">' +
      '<button class="bigbtn start" id="sidSheetOk" style="margin:0;flex:1">我已记下，继续付款</button>' +
      '<button class="bigbtn ghost" id="sidSheetCancel" style="margin:0;flex:1">暂不付款</button></div>' +
  '</div>';
  document.body.appendChild(mask);
  const finish = function (ok) {
    if (mask.parentNode) mask.remove();
    if (ok && typeof onOk === 'function') onOk();
  };
  $('sidSheetOk').onclick = function () { finish(true); };
  $('sidSheetCancel').onclick = function () { finish(false); };
  $('sidSheetX').onclick = function () { finish(false); };
  mask.onclick = function (e) { if (e.target === mask) finish(false); };
}
function payQrUrl(u) {
  const s = String(u || '');
  if (!s) return '';
  if (/^(data:|https?:)/i.test(s)) return s;
  if (s.charAt(0) === '/') {
    // statusOf().serverUrl 是原生配置原值（wss:// / ws:// / 裸域名），
    // 图片必须走 http(s)，否则拼出 wss://.../uploads/xxx.png 无法加载。
    let base = String((statusOf() || {}).serverUrl || '').replace(/\/$/, '');
    if (/^wss:\/\//i.test(base)) base = 'https://' + base.replace(/^wss:\/\//i, '');
    else if (/^ws:\/\//i.test(base)) base = 'http://' + base.replace(/^ws:\/\//i, '');
    else if (!/^https?:\/\//i.test(base)) base = 'https://' + base;
    return base + s;
  }
  return s;
}
function payIdentityOk(me, name, id) {
  const u = (me && me.user) || me || {};
  const names = [u.nickname, u.gameName, u.username]
    .map(function (x) { return String(x == null ? '' : x).trim(); }).filter(Boolean);
  const ids = [u.gameId, u.id]
    .map(function (x) { return String(x == null ? '' : x).trim().replace(/^#/, ''); }).filter(Boolean);
  const n = String(name || '').trim(), i = String(id || '').trim().replace(/^#/, '');
  return !!n && !!i && names.indexOf(n) >= 0 && ids.indexOf(i) >= 0;
}
function refreshMemberAfterPay() {
  pGet('/auth/me').then(function (me) {
    if (!me) return;
    if (typeof S === 'object') {
      S.memberLevel = Number(me.memberLevel) || 0;
      S.memberLabel = me.memberLabel || S.memberLabel;
      S.memberDaysLeft = Number(me.memberDaysLeft) || 0;
      S.memberExpireAt = me.memberExpireAt || '';
      S.memberExpired = !!me.memberExpired;
    }
    renderSubscribe();
  }).catch(function () { renderSubscribe(); });
}
function openPaySheet(tier, me) {
  pPost('/pay/create', { tier: tier }).then(function (order) {
  if (!order || !order.orderNo) { toast('下单失败：没有拿到订单号'); return; }
  var mode = order.mode || 'manual';
  const amount = order.amount;
  const who = (me && me.user) || me || {};
  const sid = String((me && me.subscriptionId) || (who && who.subscriptionId) || '');
  const qr = payQrUrl(order.qrData || '');
  const isImg = /^(data:image\/|https?:\/\/)/i.test(qr);
  const qrHtml = qr
    ? (isImg
      ? '<img src="' + esc(qr) + '" alt="收款二维码" style="width:100%;max-height:240px;object-fit:contain;background:#fff">' +
        '<div style="font-size:12px;color:#666;margin-top:6px">请扫码支付 ¥' + esc(amount) + (order.qrMethod ? '（' + esc(order.qrMethod) + '）' : '') + '</div>'
      : '<a href="' + esc(qr) + '" target="_blank" rel="noopener" style="color:var(--brand)">点此打开支付链接</a>')
    : '<div style="font-size:12px;color:#888">' + (mode === 'manual' ? '站长尚未上传收款二维码，请联系站长。' : '测试模式：点下方按钮模拟到账。') + '</div>';

  closePaySheet();
  const mask = document.createElement('div');
  mask.id = 'stzbPaySheet';
  mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:99999;display:flex;align-items:center;justify-content:center;padding:14px';
  mask.innerHTML = '<div style="background:var(--card,#fff);color:var(--text,#222);border-radius:12px;width:100%;max-width:360px;max-height:88vh;overflow:auto;padding:16px;box-sizing:border-box">' +
    '<div style="display:flex;align-items:center;justify-content:center;position:relative;font-weight:700;font-size:15px;margin-bottom:8px">扫码支付 · ' + esc(order.title || '') +
      '<span id="paySheetX" style="position:absolute;right:0;top:-2px;font-size:22px;line-height:1;cursor:pointer">×</span></div>' +
    '<div style="text-align:center;font-size:12px;color:#666">订单号 ' + esc(order.orderNo) + '　应付 <b style="color:var(--brand)">¥' + esc(amount) + '</b></div>' +
    '<div style="margin:12px 0;text-align:center">' + qrHtml + '</div>' +
    (order.qrNote ? '<div style="font-size:12px;color:#666;margin-bottom:8px">' + esc(order.qrNote) + '</div>' : '') +
    (mode === 'manual' ? '<div style="font-size:12px;color:#c0392b;font-weight:700;margin-bottom:8px">请务必按 ¥' + esc(amount) + ' 付款（你的专属金额），并在付款备注<b>只填 5 位订阅ID ' + esc(sid) + '</b>，否则无法对账。</div>' : '') +
    '<div style="border-top:1px solid var(--line,#ddd);padding-top:10px;margin-top:8px;font-size:12px;color:#666">付款前请核对身份（与网站内显示一致）</div>' +
    '<label style="display:block;font-size:12px;margin-top:8px">网站中的名字<input id="paySheetName" type="text" autocomplete="off" value="' + esc(who.nickname || who.gameName || who.username || '') + '" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit"></label>' +
    '<label style="display:block;font-size:12px;margin-top:8px">数字ID<input id="paySheetId" type="text" autocomplete="off" value="' + esc(who.gameId || who.id || '') + '" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit"></label>' +
    '<div id="paySheetCheck" style="font-size:11px;color:#b26a00;margin-top:6px"></div>' +
    '<div style="display:flex;gap:8px;margin-top:12px">' +
      (mode === 'manual' ? '<button class="bigbtn start" id="paySheetSubmit" disabled style="margin:0;flex:1">我已支付</button>' : '') +
      (mode === 'mock' ? '<button class="bigbtn start" id="paySheetMock" disabled style="margin:0;flex:1">模拟支付成功</button>' : '') +
      '<button class="bigbtn ghost" id="paySheetCancel" style="margin:0;flex:1">关闭</button>' +
    '</div>' +
    '<div id="paySheetTip" style="font-size:12px;color:#666;text-align:center;margin-top:8px">' +
      (mode === 'aggregator' ? '扫码付款后会自动到账，请保持本页打开。' : '等待支付…') + '</div>' +
  '</div>';
  document.body.appendChild(mask);

  const $p = function (id) { return document.getElementById(id); };
  const nameEl = $p('paySheetName'), idEl = $p('paySheetId');
  const checkEl = $p('paySheetCheck'), tipEl = $p('paySheetTip');
  const mainBtn = $p('paySheetSubmit') || $p('paySheetMock');
  function refreshIdentity() {
    const ok = payIdentityOk(me, nameEl.value, idEl.value);
    if (mainBtn) mainBtn.disabled = !ok;
    checkEl.textContent = ok ? '身份校验通过，可以提交付款申报。' : '名字与数字ID都填对后，「我已支付」才会解锁。';
    checkEl.style.color = ok ? '#2e8b57' : '#b26a00';
    return ok;
  }
  [nameEl, idEl].forEach(function (el) { el.oninput = refreshIdentity; el.onchange = refreshIdentity; });
  refreshIdentity();
  $p('paySheetX').onclick = closePaySheet;
  $p('paySheetCancel').onclick = closePaySheet;
  mask.onclick = function (e) { if (e.target === mask) closePaySheet(); };

  if (mainBtn) mainBtn.onclick = function () {
    if (!refreshIdentity()) { toast('请先正确填写网站名字与数字ID'); return; }
    mainBtn.disabled = true;
    var act = (mode === 'mock')
      ? pPost('/pay/mock-notify', { orderNo: order.orderNo })
      : pPost('/pay/submit', { orderNo: order.orderNo, siteName: nameEl.value.trim(), siteId: idEl.value.trim(), note: sid });
    act.then(function () {
      if (mode === 'mock') { closePaySheet(); refreshMemberAfterPay(); toast('支付成功，会员已生效'); }
      else { tipEl.textContent = '已提交，等待站长确认收款…'; mainBtn.textContent = '已提交，等待确认'; }
    }).catch(function (e) { toast('提交失败：' + (e.message || e)); mainBtn.disabled = false; });
  };

  function check() {
    if (!document.getElementById('stzbPaySheet')) { closePaySheet(); return; }
    pGet('/pay/status/' + encodeURIComponent(order.orderNo)).then(function (d) {
      if (!document.getElementById('stzbPaySheet')) return;
      if (d && d.status === 'paid') {
        closePaySheet(); refreshMemberAfterPay(); toast('支付成功，会员已生效');
      } else if (tipEl) {
        tipEl.textContent = d && d.status === 'submitted' ? '已提交，等待站长确认收款…'
          : (d && d.status === 'closed' ? '订单已关闭，如有疑问请联系站长。' : '等待支付…（订单号 ' + order.orderNo + '）');
      }
    }).catch(function () { /* 轮询偶发失败不打断，下轮再试 */ });
  }
  paySheetTimer = setInterval(check, 2000);
  check();
  }).catch(function (e) { toast('下单失败：' + (e.message || e)); });
}

function showPayOrders() {
  pGet('/pay/orders').then(function (d) {
  var list = (d && d.orders) || [];
  var st = { pending: '待付款', submitted: '已申报待核销', paid: '已支付', closed: '已关闭' };
  var rows = list.length ? list.map(function (o) {
    return '<div class="kv"><span>' + esc(o.orderNo || '') + '</span><b>' + esc(o.title || ('等级 ' + (o.tier || ''))) +
      ' ¥' + esc(o.amount || 0) + ' · ' + esc(st[o.status] || o.status || '') + '</b></div>';
  }).join('') : '<div class="hint">还没有订单</div>';
  var mask = document.createElement('div');
  mask.id = 'stzbPaySheet';
  mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:99999;display:flex;align-items:center;justify-content:center;padding:14px';
  mask.innerHTML = '<div style="background:var(--card,#fff);color:var(--text,#222);border-radius:12px;width:100%;max-width:360px;max-height:80vh;overflow:auto;padding:16px;box-sizing:border-box">' +
    '<div style="display:flex;align-items:center;justify-content:center;position:relative;font-weight:700;font-size:15px;margin-bottom:10px">我的订单' +
      '<span id="payOrdersX" style="position:absolute;right:0;top:-2px;font-size:22px;line-height:1;cursor:pointer">×</span></div>' + rows + '</div>';
  document.body.appendChild(mask);
  $('payOrdersX').onclick = closePaySheet;
  mask.onclick = function (e) { if (e.target === mask) closePaySheet(); };
  }).catch(function (e) { toast('订单读取失败：' + (e.message || e)); });
}

/* ---------------------------- 会员订阅 ---------------------------- */
function renderSubscribe(_retried) {
  $('view').innerHTML = loadingBox('读取会员信息…');
  var cfgErr = null;
  Promise.all([
    pGet('/auth/me').catch(function () { return null; }),
    pGet('/pay/config').catch(function (e) { cfgErr = e; return null; })
  ]).then(function (arr) {
    var me = arr[0] || {}, cfg = arr[1] || {};
    // 站点连接抖动时先自动重试一次，再显示明确诊断，别静默变成「没有档位」
    if (cfgErr && !_retried) { setTimeout(function () { renderSubscribe(true); }, 1200); return; }
    var box = $('view'); if (!box) return;
    var lv = Number(me.memberLevel) || 0;
    var sid = String(me.subscriptionId || '');
    var label = me.memberLabel || '观局 · 免费';
    var days = Number(me.memberDaysLeft) || 0;
    var status = me.memberExpired ? '（已到期）'
      : (days > 0 ? '（剩余 ' + days + ' 天，到期 ' + (me.memberExpireAt || '-') + '）' : (lv > 0 ? '（长期有效）' : ''));
    var gift = me.gift || {};
    var h = '<div class="card"><b style="font-size:14px">会员订阅</b>' +
      '<div class="meta">当前身份：<b>' + esc(label) + '</b> ' + esc(status) + '</div></div>';
    if (sid) {
      h += '<div class="card" style="border-color:var(--brand)"><b style="font-size:13px">我的订阅ID</b>' +
        '<div style="text-align:center;padding:8px 0 4px"><span style="font-size:34px;font-weight:800;letter-spacing:7px;color:var(--brand);font-family:ui-monospace,Menlo,Consolas,monospace">' + esc(sid) + '</span></div>' +
        '<div class="meta" style="text-align:center">付款备注只填这 5 位 · 长期固定 · 每人唯一</div>' +
        '<div class="meta" style="margin-top:6px">点击「立即开通」时会再次弹出提醒。站长在会员分发系统里凭这个 ID 直接找到你并开通会员。</div></div>';
    }

    if (gift.pending) {
      h += '<div class="card" style="border-color:var(--brand)">' +
        '<b style="font-size:13.5px">注册礼 · 待激活</b>' +
        '<div class="meta" style="margin:5px 0">你的账号有一份「' + esc(gift.label || '同盟会员') + ' ' +
        esc(Number(gift.days) || 7) + ' 天」的注册礼。激活前不会开始计时，激活后立即生效并开始倒计时。</div>' +
        '<button class="bigbtn start" id="giftAct">立即激活</button></div>';
    } else if (gift.activatedAt) {
      h += '<div class="card tight"><div class="meta">注册礼已激活：' + esc(gift.activatedAt) + '</div></div>';
    }

    var tiers = (cfg && cfg.tiers) || [];
    if (cfg && cfg.subscribeClosed) {
      h += '<div class="card tight"><b style="font-size:13px">暂时无法订阅</b>' +
        '<div class="meta" style="margin-top:4px">订阅通道暂停中，预计 ' +
        esc(String(cfg.subscribeOpenAt || '2026-12-01').slice(0, 10)) + ' 开放。注册礼不受影响，可在上方直接激活。</div></div>';
    } else if (tiers.length) {
      h += '<div class="subt">可选档位</div>' + tiers.map(function (t) {
        var cur = Number(t.level) === lv;
        return '<div class="card tight"><div class="row"><b style="font-size:13px">' + esc(t.title) + '</b>' +
          '<span style="flex:1"></span><b style="color:var(--brand)">¥' + esc(t.price) + '</b></div>' +
          '<div class="meta">' + esc(Number(t.days) || 0) + ' 天' + (cur ? ' · 当前档位' : '') + '</div>' +
          '<button class="bigbtn start" data-pay-tier="' + esc(t.level) + '" style="margin:8px 0 0">立即开通</button></div>';
      }).join('') + (cfg && cfg.manual ? '<div class="meta" style="color:#c0392b;margin:6px 2px">价格为你的账号专属金额（每人不同）。付款时按此金额支付，并在备注填上方 5 位订阅ID，站长即可直接为你分发会员。</div>' : '');
    } else {
      var stNow = statusOf() || {};
      var diag = [];
      if (cfgErr) diag.push('连接失败：' + (cfgErr.message || cfgErr));
      if (!stNow.serverUrl) diag.push('未配置站点地址');
      if (appMode() === 'local') diag.push('当前为单机模式，支付需切到站点模式');
      h += '<div class="card tight"><b style="font-size:13px">没有读到可购买档位</b>' +
        '<div class="meta" style="margin-top:4px">' + esc(diag.join('；') || '站点暂未返回档位，请稍后重试') + '</div>' +
        '<div class="meta" style="margin-top:4px">后端：' + esc(stNow.serverUrl || '未配置') + '</div>' +
        '<button class="bigbtn ghost" id="subRetry" style="margin-top:8px">重新读取</button></div>';
    }

    h += '<div class="card tight"><b style="font-size:13px">兑换码</b>' +
      '<div class="meta">站长发放的兑换码可在「兑换码」页输入，立即获得对应会员等级与天数。</div></div>' +
      '<button class="bigbtn ghost" id="subRedeem">输入兑换码</button>' +
      '<button class="bigbtn ghost" id="subOrders">我的订单</button>' +
      '<button class="bigbtn ghost" id="subWeb">在网页端打开订阅页</button>';
    box.innerHTML = h;

    var ga = $('giftAct');
    if (ga) ga.onclick = function () {
      ga.disabled = true; ga.textContent = '激活中…';
      pPost('/membership/gift/activate', {}).then(function (r) {
        toast('已激活：' + ((r && r.memberLabel) || '同盟会员') + '，' + ((r && r.memberDaysLeft) || 0) + ' 天后到期');
        renderSubscribe();
      }).catch(function (e) {
        toast('激活失败：' + (e.message || e));
        ga.disabled = false; ga.textContent = '立即激活';
      });
    };
    var rd = $('subRedeem'); if (rd) rd.onclick = function () { setView('redeem'); };
    var od = $('subOrders'); if (od) od.onclick = function () { showPayOrders(); };
    var rt = $('subRetry'); if (rt) rt.onclick = function () { renderSubscribe(); };
    var payBtns = document.querySelectorAll('[data-pay-tier]');
    Array.prototype.forEach.call(payBtns, function (b) {
      b.onclick = function () {
        var go = function () { openPaySheet(Number(b.getAttribute('data-pay-tier')), me); };
        if (sid) showSubIdConfirm(sid, go); else go();
      };
    });
    var wb = $('subWeb'); if (wb) wb.onclick = function () {
      try { var r = JSON.parse(STZB.openPortal()); if (r && r.ok === false) toast(r.msg || '打开失败'); } catch (e) { toast('打开失败'); }
    };
  }).catch(function (e) {
    var box = $('view'); if (box) box.innerHTML = errBox('读取失败：' + (e.message || e));
  });
}

/* --------------------- 会员分发（仅站长可见入口） ---------------------
 * 付款人备注 5 位订阅ID → 这里按 ID 查人 → 选等级/天数 → 确认后立即生效。
 * 接口与网页后台完全同一套，服务端有 requireSiteAdmin 兜底。 */
const DIST_LEVELS_M = [[0,'观局·免费'],[2,'掌幕·订阅'],[3,'执世·专属'],[4,'掌幕·测试'],[5,'执世·站长签发'],[6,'掌幕·站长签发']];
function distLogHtml(rows) {
  var list = (rows && rows.length) ? rows : [];
  if (!list.length) return '<div class="hint">暂无分发记录</div>';
  return list.map(function (x) {
    return '<div class="kv"><span>' + esc(x.createdAt || '') + ' · ' + esc(x.subId || '') + '</span><b>' +
      esc(x.targetName || ('#' + x.targetId)) + '：' + esc(x.fromLevel) + '→' + esc(x.toLevel) + ' · ' +
      (x.permanent ? '永久' : (x.days || 0) + ' 天' + (x.stack ? '（叠加）' : '')) + '</b></div>';
  }).join('');
}
function renderMemberDistribute() {
  $('view').innerHTML = loadingBox('校验站长权限…');
  pGet('/auth/me').then(function (me) {
    var perms = (me && me.permissions) || {};
    if (!perms.siteAdmin && !(me && me.user && me.user.platformRole === '站长')) {
      $('view').innerHTML = '<div class="card"><b>需要站长权限</b><div class="meta">会员分发仅站长可使用。</div></div>';
      return;
    }
    $('view').innerHTML = '<div class="card"><b style="font-size:14px">会员分发</b>' +
      '<div class="meta" style="margin:5px 0">输入付款人备注的 5 位订阅ID，查到账号后选等级和天数，确认即生效。</div>' +
      '<div style="display:flex;gap:8px"><input id="mdSid" type="text" inputmode="numeric" maxlength="5" placeholder="5 位订阅ID" ' +
        'style="flex:1;min-width:0;padding:10px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit;font-size:18px;letter-spacing:5px;text-align:center">' +
        '<button class="bigbtn start" id="mdSearch" style="margin:0;width:auto;padding:0 16px">查询</button></div>' +
      '<div class="hint" id="mdTip" style="margin-top:6px"></div></div>' +
      '<div id="mdResult"></div>' +
      '<div class="card tight"><b style="font-size:13px">最近分发</b><div id="mdRecent" style="margin-top:6px"></div></div>';
    $('mdSearch').onclick = function () { mdSearch(String(($('mdSid').value || '')).replace(/\D/g, '').slice(0, 5)); };
    $('mdSid').onkeydown = function (e) { if (e.keyCode === 13 || e.key === 'Enter') $('mdSearch').click(); };
    pGet('/admin/member-distribute/recent').then(function (g) {
      var box = $('mdRecent'); if (box) box.innerHTML = distLogHtml((g && g.rows) || []);
    }).catch(function () {});
  }).catch(function (e) { $('view').innerHTML = errBox('读取失败：' + (e.message || e)); });
}
function mdSearch(sid) {
  var tip = $('mdTip'); if (!sid || sid.length !== 5) { if (tip) tip.textContent = '请输入 5 位订阅ID'; return; }
  if (tip) tip.textContent = '查询中…';
  pGet('/admin/member-distribute/lookup', { sid: sid }).then(function (d) {
    if (tip) tip.textContent = '';
    var box = $('mdResult'); if (!box) return;
    if (!d || !d.ok) {
      box.innerHTML = '<div class="card"><b>没有查到账号</b><div class="meta">' + esc((d && d.error) || '请核对订阅ID') + '</div></div>' +
        '<div class="card tight"><b style="font-size:13px">该ID的分发记录</b>' + distLogHtml(d && d.recent) + '</div>';
      return;
    }
    var u = d.user;
    box.innerHTML = '<div class="card"><b style="font-size:13px">查到账号 <span class="code">' + esc(d.subId) + '</span></b>' +
      '<div class="kv" style="margin:8px 0">' +
        '<div><span>昵称</span><b>' + esc(u.nickname || '-') + '</b></div>' +
        '<div><span>登录账号</span><b>' + esc(u.username || '-') + '</b></div>' +
        '<div><span>游戏名 / 数字ID</span><b>' + esc(u.gameName || '-') + ' / ' + esc(u.gameId || '-') + '</b></div>' +
        '<div><span>同盟</span><b>' + esc(u.allianceName || '未绑定') + '</b></div>' +
        '<div><span>当前会员</span><b>' + esc(u.memberLabel || '-') + '</b></div>' +
        '<div><span>有效期</span><b>' + (u.memberExpireAt ? esc(u.memberExpireAt) : '永久 / 无到期') + '</b></div></div>' +
      '<label style="display:block;font-size:12px;margin-top:8px">会员等级<select id="mdLevel" style="width:100%;margin-top:4px;padding:9px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit">' +
        DIST_LEVELS_M.map(function (x) { return '<option value="' + x[0] + '">' + esc(x[1]) + '</option>'; }).join('') + '</select></label>' +
      '<label style="display:block;font-size:12px;margin-top:8px">有效期（天，留空按等级默认）<input id="mdDays" type="number" min="1" max="36500" placeholder="如 30 / 60" ' +
        'style="width:100%;margin-top:4px;padding:9px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit"></label>' +
      '<label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-top:8px"><input id="mdPerm" type="checkbox"> 永久有效</label>' +
      '<label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-top:6px"><input id="mdStack" type="checkbox" checked> 叠加到当前到期时间</label>' +
      '<label style="display:block;font-size:12px;margin-top:8px">核销备注<input id="mdNote" type="text" maxlength="120" placeholder="选填：如 微信已收款" ' +
        'style="width:100%;margin-top:4px;padding:9px;border:1px solid var(--line,#ddd);border-radius:8px;background:transparent;color:inherit"></label>' +
      '<button class="bigbtn start" id="mdGrant" style="margin:12px 0 0">确认分发，立即生效</button>' +
      '<div class="hint" id="mdGrantTip" style="margin-top:6px"></div></div>' +
      '<div class="card tight"><b style="font-size:13px">该账号的分发记录</b>' + distLogHtml(d.recent) + '</div>';
    $('mdGrant').onclick = function () {
      var btn = $('mdGrant'), gt = $('mdGrantTip');
      btn.disabled = true; gt.textContent = '正在分发…';
      pPost('/admin/member-distribute/grant', {
        sid: d.subId,
        level: Number($('mdLevel').value),
        days: String($('mdDays').value || '').trim(),
        permanent: !!$('mdPerm').checked,
        stack: !!$('mdStack').checked,
        note: String($('mdNote').value || '').trim()
      }).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || '分发失败');
        toast('分发成功，会员已生效');
        mdSearch(d.subId);
        pGet('/admin/member-distribute/recent').then(function (g) {
          var box = $('mdRecent'); if (box) box.innerHTML = distLogHtml((g && g.rows) || []);
        }).catch(function () {});
      }).catch(function (e) {
        gt.textContent = '分发失败：' + (e.message || e);
        btn.disabled = false;
      });
    };
  }).catch(function (e) {
    if (tip) tip.textContent = '查询失败：' + (e.message || e);
  });
}

/* ===================== 同盟数据同步（云端 → 本机） =====================
 * 成员账号「看不到盟里的数据」有三种成因：账号没绑盟（aid=0）、本机库是空库、
 * 客户端从来不主动拉。这里给一个显式按钮：先用 /sync/status 对比云端行数，
 * 再按表 /sync/pull 增量拉，经本机内核 __localIngest 写进战报 / 城池战报 /
 * 成员名单 / 攻城考勤四张表。
 *
 * 🔴 只走 /api/platform/sync/pull：服务端按 token 里的 alliance_id 分库下发，
 *    客户端绝不自己拼 aid（否则会把别盟数据灌进本机）。
 * 🔴 sync/pull 的返回已被服务端全局 camelize：changes 的键是 battleReportOther 这种，
 *    行内字段也是 camelCase —— 正好是 __localIngest 认的格式，不用再转。
 */
/* 【2026-12-04】成员名单（team_user）从同步清单里移除。
 * 服务端已把它改成「只存档、不下发」：名单由各端用自己刚抓到的那一份显示，
 * 云端只当存档。留在清单里只会每轮白跑一次请求，还会把别盟名单灌进本机索引
 * （用户反馈「短暂显示我是别的盟成员」的一半来源）。 */
var ALS_TABLES = [
  { t: 'battle_report_other', k: 'battleReportOther', lb: '战报', local: '战报' },
  { t: 'battle_report', k: 'battleReport', lb: '城池战报', local: '' },
  { t: 'attack_attendance', k: 'attackAttendance', lb: '攻城考勤', local: '' }
];
var ALS = { aid: 0, name: '', running: false, stop: false, asking: false };

/* 强制走远端（单机模式也要能拉云端）。apiAsync 每次调用都重新判定模式，
   所以这里每次调用前把模式缓存刷成 site，调用结束再切回去。 */
function alsRemote(method, path, params, body, timeout) {
  var wasLocal = (appMode() === 'local');
  if (wasLocal && typeof MODE === 'object') { MODE.cur = 'site'; MODE.at = Date.now(); }
  return apiAsync(method, path, params, body, timeout).then(function (r) {
    if (wasLocal && typeof MODE === 'object') { MODE.cur = 'local'; MODE.at = Date.now(); }
    return r;
  }, function (e) {
    if (wasLocal && typeof MODE === 'object') { MODE.cur = 'local'; MODE.at = Date.now(); }
    throw e;
  });
}
function alsKey(aid) { return 'stzbAllySync:' + (Number(aid) || 0); }
function alsState(aid) {
  try { return JSON.parse(localStorage.getItem(alsKey(aid)) || '{}') || {}; } catch (e) { return {}; }
}
function alsSave(aid, st) {
  try { localStorage.setItem(alsKey(aid), JSON.stringify(st)); } catch (e) { /* 隐私模式忽略 */ }
}
function alsLog(txt) {
  var el = $('alsLog');
  if (!el) return;
  var d = document.createElement('div');
  d.style.cssText = 'font-size:11.5px;color:var(--sub,#888);line-height:1.6';
  d.textContent = txt;
  el.appendChild(d);
  el.scrollTop = el.scrollHeight;
}
function alsProg(done, total, txt) {
  var bar = $('alsBar'), lab = $('alsProgTxt');
  if (bar) bar.style.width = Math.round((total ? done / total : 0) * 100) + '%';
  if (lab) lab.textContent = txt || '';
}

/* ---------------- 跨盟保护：本机库里的数据到底是哪个盟的 ----------------
 * 本机库（brain.js 的 sql.js）一张业务表只有一套数据，没有 alliance_id 列 ——
 * 换盟之后再来同步，前一个盟的战报 / 成员 / 考勤就和新盟的混在一起，
 * 看板、成员卡、考勤统计全部会串。所以同步前必须先确认归属：
 *   ① stzbLocalOwner       最近一次同步 / 入库时记下的「本机库属于哪个盟」
 *   ② stzbAllySync:<aid>   每个盟各自的同步记账（rows>0 说明往本机写过）
 * 两个都没有（纯本机抓的数据、没登录过）时，再抽 200 条本地战报按
 * 攻/守同盟名反推一次：出现当前盟名就算同盟，否则给出占多数的那个盟名。
 * 判定成「别的盟」后交给用户选：确定 = 删了再载入，取消 = 不载入也不删。
 */
var ALS_OWNER_KEY = 'stzbLocalOwner';

function alsOwner() {
  try {
    var o = JSON.parse(localStorage.getItem(ALS_OWNER_KEY) || 'null');
    return (o && typeof o === 'object' && Number(o.aid) > 0) ? o : null;
  } catch (e) { return null; }
}
function alsSetOwner(aid, name) {
  if (!(Number(aid) > 0)) return;
  try {
    localStorage.setItem(ALS_OWNER_KEY, JSON.stringify({
      aid: Number(aid), name: String(name || ''), at: Date.now()
    }));
  } catch (e) { /* 隐私模式忽略 */ }
}
/* 登录态里带同盟时顺手补记一次归属（数据端刚抓完数据、还没同步过的情况） */
function alsMarkOwnerFromSession() {
  if (alsOwner()) return;
  var aid = 0, nm = '';
  try {
    var s = JSON.parse(localStorage.getItem('stzb.session') || '{}') || {};
    aid = Number(s.allianceId || s.alliance_id || 0) || 0;
    nm = s.allianceName || s.alliance_name || '';
  } catch (e) { }
  if (aid > 0) alsSetOwner(aid, nm);
}
/* 本机库现有业务数据量（战报 / 成员；本机内核没就绪时都是 0，ready=false） */
function alsLocalCounts() {
  var info = null;
  try {
    info = (typeof window.__localInfo === 'function') ? window.__localInfo() : null;
  } catch (e) { info = null; }
  var t = (info && info.tables) || {};
  var battles = Number(t['战报'] || 0) || 0;
  var teams = Number(t['成员'] || 0) || 0;
  if (!isFinite(battles)) battles = 0;
  if (!isFinite(teams)) teams = 0;
  return { battles: battles, teams: teams, rows: battles + teams, tables: t, ready: !!(info && !info.dbErr) };
}
/* 往本机库写过数据、但不是当前盟的那些记账 */
function alsOtherSynced(aid) {
  var out = [];
  try {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (!k || k.indexOf('stzbAllySync:') !== 0) continue;
      var id = Number(k.slice('stzbAllySync:'.length)) || 0;
      if (!id || id === Number(aid)) continue;
      var st = alsState(id), rows = 0;
      var tb = st.tables || {};
      Object.keys(tb).forEach(function (t) { rows += Number((tb[t] || {}).rows || 0) || 0; });
      if (rows > 0) out.push({ aid: id, name: st.name || '', rows: rows });
    }
  } catch (e) { }
  out.sort(function (a, b) { return b.rows - a.rows; });
  return out;
}
/* 盟名归一化：丨/空格 去掉、漢→汉 —— 和服务端 normUnionName 同一套折叠口径 */
function alsNormName(s) {
  return String(s || '').replace(/\s+/g, '').replace(/[丨|]/g, '').replace(/漢/g, '汉').toLowerCase();
}
/* 兜底推断：抽本机最近 200 条战报，看攻/守同盟名里有没有当前盟 */
function alsSampledOwner(curName) {
  return new Promise(function (resolve) {
    if (typeof window.__localApi !== 'function') { resolve(null); return; }
    var cur = alsNormName(curName);
    window.__localApi('GET', '/game/battleReport/other/new?page=0&size=200', null, {}).then(function (r) {
      var rows = ((r && r.body) || {}).content || [];
      var cnt = {}, total = 0, hitCur = 0;
      rows.forEach(function (x) {
        var ns = [x.attackUnionName, x.defendUnionName, x.attack_union_name, x.defend_union_name];
        ns.forEach(function (raw) {
          var n = alsNormName(raw);
          if (!n) return;
          total++;
          cnt[n] = (cnt[n] || 0) + 1;
          if (cur && n === cur) hitCur++;
        });
      });
      if (!total) { resolve(null); return; }
      if (hitCur > 0) { resolve({ sameAlliance: true, name: curName }); return; }
      var best = '', bn = 0;
      Object.keys(cnt).forEach(function (k) { if (cnt[k] > bn) { bn = cnt[k]; best = k; } });
      resolve({ sameAlliance: false, name: best, samples: total });
    }).catch(function () { resolve(null); });
  });
}
/* 同步前判定：返回 null = 本机库没有别的盟的数据，可以直接拉。
   判定链：同一盟 → 放行；空库 → 只改归属；有标记/有记账 → 提示；
   两个都没有 → 抽本机战报推断，推不出来就当没冲突（不误拦）。 */
function alsConflict(aid, curName) {
  if (!(Number(aid) > 0)) return Promise.resolve(null);   // 没绑盟：本来就不给同步
  var own = alsOwner();
  if (own && Number(own.aid) === Number(aid)) return Promise.resolve(null);   // 同一个盟
  var local = alsLocalCounts();
  if (!local.rows && local.ready) {          // 确认空库：不用删，改个归属就完事
    alsSetOwner(aid, curName);
    return Promise.resolve(null);
  }
  var others = alsOtherSynced(aid);
  var suspect = own || (others.length ? others[0] : null);
  if (suspect) {
    return Promise.resolve({ ownerAid: Number(suspect.aid) || 0,
      ownerName: suspect.name || ('#' + suspect.aid),
      battles: local.battles, teams: local.teams, guess: false });
  }
  return alsSampledOwner(curName).then(function (s) {
    if (!s) return null;                      // 读不到本机战报：不拦，避免误伤
    if (s.sameAlliance) { alsSetOwner(aid, curName); return null; }
    return { ownerAid: 0, ownerName: s.name || '', guess: true,
      battles: local.battles, teams: local.teams };
  });
}
/* 删本机这部分数据：业务表全清（保留账号 / 会话 / 本机设置），
   同步游标一起清 —— 表都空了还留着 cursor，下次会以为「已同步」直接跳过全量。 */
function alsWipeLocal(aid, name) {
  var out = { ok: true, tables: 0 };
  try {
    if (typeof window.__localWipeData === 'function') {
      out = window.__localWipeData() || out;
    } else if (typeof window.__localFlush === 'function') {
      window.__localFlush();
      out = { ok: false, error: '本机内核未就绪（__localWipeData 缺失）' };
    }
  } catch (e) {
    out = { ok: false, error: (e && e.message) || String(e) };
  }
  /* 🔴 2026-12-01 换盟不换库的根因：本机有两套存储 ——
     ① brain 的 sql.js 本机库（同步/拉取写这里，__localWipeData 清这里）
     ② 抓取端 native 的消息缓存（STZB.getMessages 读它）
     而概览/战报/成员页读的全是 ②。只清 ① 的话，页面一条都不会变，
     用户看到的就是「换了盟、点了拉取，显示的还是旧盟数据」。
     所以清库必须两边一起清：STZB.clearLocal() 清抓取缓存（含待上报队列，
     旧盟的报文本来也会被服务端归属验证拒掉）。 */
  try { if (typeof STZB !== 'undefined' && STZB.clearLocal) STZB.clearLocal(); } catch (e) { }
  try {
    var kill = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf('stzbAllySync:') === 0) kill.push(k);
    }
    kill.forEach(function (k) { localStorage.removeItem(k); });
  } catch (e) { }
  /* 设置里手填的「我方同盟」还指着旧盟的话，ourUnion() 会一直返回旧名
     （它优先读这个键），页面上的战况/战报就永远按旧盟算 —— 一起清掉。 */
  try {
    var fixed = (localStorage.getItem('ourUnion') || '').trim();
    if (fixed && (!name || alsNormName(fixed) !== alsNormName(name))) localStorage.removeItem('ourUnion');
  } catch (e) { }
  if (out.ok !== false) alsSetOwner(aid, name);
  return out;
}
/* 换盟自动换库（2026-12-01 用户反馈「换了新同盟，数据还是旧盟的，没有自动清除和换新」）：
   /client/features 里的 allianceId 变了 = 用户换盟了。本机库 + 抓取缓存里全是上一个盟的
   数据，留着一定串（看板、成员、考勤、战报全错），页面还会一直顶着旧盟名字。
   规则：
     同一个盟（归属 aid 相同）        → 什么都不做
     归属 aid 变了                    → 直接清（本机库 + 抓取缓存 + 同步记账 + 手填盟名）
     从没记过归属但库里有数据          → 抽样本机战报推断，确认不是当前盟才清
     空库                             → 只改归属，不删
   返回 Promise<boolean>：true = 这次真的清了一次。 */
var ALS_SWITCHING = false;
var ALS_SWITCH_RETRY = 0;
function alsCheckAllianceSwitch(cf) {
  return new Promise(function (resolve) {
    if (ALS_SWITCHING) { resolve(false); return; }
    var aid = Number((cf && cf.allianceId) || 0);
    if (!(aid > 0)) { resolve(false); return; }          // 没绑盟：交给概览的红卡提示
    var name = String((cf && cf.allianceName) || '');
    var own = alsOwner();
    if (own && Number(own.aid) === aid) { resolve(false); return; }   // 同一个盟，不动
    var local = alsLocalCounts();
    /* 🔴 光看 brain 本机库不够：本机库可能是空的（同步一直失败），
       但抓取端缓存里已经堆了几千条上一个盟的战报/成员 —— 那才是页面上看得见的数据。 */
    var nativeRows = 0;
    try {
      if (typeof statsMap === 'function') {
        var sm = statsMap() || {};
        Object.keys(sm).forEach(function (k) { nativeRows += Number(sm[k]) || 0; });
      }
    } catch (e) { }
    var hasData = !!(local.ready && local.rows > 0) || nativeRows > 0;
    if (!own && !hasData) { alsSetOwner(aid, name); resolve(false); return; }  // 空库只改归属
    if (!own) {
      /* 没记过归属（纯本机抓取、没同步过）：抽 200 条本机战报反推。
         命中当前盟名就算同盟 → 只改归属；否则按换盟清理。 */
      alsSampledOwner(name).then(function (s) {
        if (s && s.sameAlliance) { alsSetOwner(aid, name); resolve(false); return; }
        var guess = (s && s.name) || '';
        if (!guess) { try { if (typeof ourUnion === 'function') guess = ourUnion() || ''; } catch (e) { } }
        doSwitch(aid, name, guess);
      }).catch(function () { resolve(false); });
      return;
    }
    doSwitch(aid, name, own.name || '');

    function doSwitch(a2, n2, oldName) {
      /* 内核可能还在启动（__localWipeData 由 brain 注入）。这时候直接清只会清掉
         抓取缓存、留下本机库里的旧盟数据 —— 停 3 秒重试，最多 6 次；真的起不来
         再退化处理，别让页面一直卡在旧盟上。 */
      if (typeof window.__localWipeData !== 'function' && ALS_SWITCH_RETRY < 6) {
        ALS_SWITCH_RETRY++;
        setTimeout(function () {
          try { alsCheckAllianceSwitch({ allianceId: a2, allianceName: n2 }); } catch (e) { }
        }, 3000);
        resolve(false); return;
      }
      ALS_SWITCH_RETRY = 0;
      ALS_SWITCHING = true;
      var w = alsWipeLocal(a2, n2);
      ALS_SWITCHING = false;
      if (w && w.ok === false) {
        try { toast('旧盟数据清理失败：' + (w.error || '未知原因')); } catch (e) { }
        resolve(false); return;
      }
      try {
        alsLog('检测到换盟：已清空' + (oldName ? '「' + oldName + '」' : '上一个同盟') +
          '的本机数据（' + Number(w && w.tables || 0) + ' 张表），归属改为「' +
          (n2 || ('#' + a2)) + '」');
      } catch (e) { }
      try { toast('检测到换盟，已清空旧同盟 ' + Number(w && w.tables || 0) + ' 张表的数据'); } catch (e) { }
      /* 概览名单卡是缓存的（收到就固定 60 秒），换盟后不清就会继续显示旧盟那 378 人 */
      try {
        if (typeof OV_ROSTER === 'object' && OV_ROSTER) {
          OV_ROSTER.html = ''; OV_ROSTER.count = null; OV_ROSTER.aid = null;
          OV_ROSTER.ts = 0; OV_ROSTER.newData = true;
        }
      } catch (e) { }
      try {
        if (typeof S === 'object' && S && S.view === 'overview' && typeof renderOverview === 'function') renderOverview();
      } catch (e) { }
      /* 「换新」那一步：清完直接按当前盟拉一轮（用户点「数据拉取」要的就是这个）。
         内核没就绪 / 没登录时 alsStart 自己会打日志并返回，不会卡住。 */
      try { ALS.aid = Number(a2) || 0; ALS.name = n2 || ''; } catch (e) { }
      if (typeof alsStart === 'function' && typeof window.__localIngest === 'function') {
        setTimeout(function () { try { alsStart(); } catch (e) { } }, 900);
      }
      resolve(true);
    }
  });
}
/* 同步前的确认框：确定 = 删了再载入 / 取消 = 不载入也不删 */
function alsConfirmWipe(cf, onOk) {
  var who = cf.ownerName ? '「' + esc(cf.ownerName) + '」' : '另一个同盟';
  var body =
    '<h3>本机库有别的同盟的数据</h3>' +
    '<p style="margin:8px 0 0">本机库现在是' + who + '的数据：战报 <b>' + fmtN(cf.battles) +
      '</b> 条、成员 <b>' + fmtN(cf.teams) + '</b> 人' +
      (cf.guess ? '（识别不出归属的旧数据）' : '') + '。</p>' +
    '<p style="margin:8px 0 0">点<b>确定</b>：删除这部分数据，然后载入云端「<b>' +
      esc(ALS.name || ('#' + ALS.aid)) + '</b>」的数据。只清业务数据，账号登录与本机设置不动。</p>' +
    '<p style="margin:8px 0 0">点<b>取消</b>：不载入、也不删除，本机库保持原样。</p>' +
    '<div class="btns" style="margin-top:12px">' +
      '<button id="alsCfNo" type="button">取消</button>' +
      '<button id="alsCfYes" class="go" type="button">确定（删除并载入）</button>' +
    '</div>';
  if (typeof sheetOpen !== 'function') {          // 极简兜底：直接执行
    try { onOk(); } catch (e) { }
    return;
  }
  var mask = sheetOpen('alsConfirmMask', body);
  mask.querySelector('#alsCfNo').onclick = function () {
    sheetClose('alsConfirmMask');
    toast('已取消：没有载入云端数据，本机数据保持原样');
  };
  mask.querySelector('#alsCfYes').onclick = function () {
    sheetClose('alsConfirmMask');
    try { onOk(); } catch (e) { toast('操作失败：' + ((e && e.message) || e)); }
  };
}

/* 把服务端行灌进本机库；返回真正写入的行数（本机内核没就绪时返回 0）。 */
/* 写入本机内核。返回 Promise<{n:写入条数, err:第一条错误, rejected:被拒原因}>。
   🔴 必须把内核的失败回执暴露出来：__localIngest 出错时回的是
      {type:'error',msg:'...'}（不是抛异常），早先只看 r.rows 会当成「写了 0 条」，
      日志里一句错都不留，用户就只能看到「同步完成，写入 0 条」这种死循环。 */
function alsIngest(tb, rows) {
  if (!rows || !rows.length) return Promise.resolve({ n: 0, err: '' });
  if (typeof window.__localIngest !== 'function') {
    return Promise.resolve({ n: 0, err: '本机内核未就绪' });
  }
  var jobs = [];
  if (tb.t === 'battle_report_other') {
    for (var i = 0; i < rows.length; i += 100) jobs.push({ type: 'battleReportOther', data: rows.slice(i, i + 100) });
  } else if (tb.t === 'battle_report') {
    var byCity = {};
    rows.forEach(function (r) {
      var c = r.cityName || r.city_name || '';
      if (!c) return;
      (byCity[c] = byCity[c] || []).push(r);
    });
    Object.keys(byCity).forEach(function (c) { jobs.push({ type: 'battleReport', cityName: c, data: byCity[c] }); });
  } else if (tb.t === 'team_user') {
    var byDay = {};
    rows.forEach(function (r) {
      var d = r.snapDate || r.snap_date || '';
      (byDay[d] = byDay[d] || []).push(r);
    });
    Object.keys(byDay).forEach(function (d) { jobs.push({ type: 'teamUser', snapDate: d, data: byDay[d] }); });
  } else if (tb.t === 'attack_attendance') {
    jobs.push({ type: 'attendance', data: rows });
  } else {
    return Promise.resolve({ n: 0, err: '不支持的表：' + tb.t });
  }
  var n = 0, err = '', rejected = '';
  return jobs.reduce(function (p, msg) {
    return p.then(function () {
      return window.__localIngest(msg).then(function (r) {
        if (!r) { err = err || '本机内核无回执'; return; }
        if (r.type === 'error') { err = err || String(r.msg || '内核写入失败'); return; }
        if (r.rejected) { rejected = rejected || String(r.detail || r.rejected); return; }
        n += Number(r.rows || 0);
      }).catch(function (e) {
        err = err || String((e && e.message) || e);
      });
    });
  }, Promise.resolve()).then(function () {
    // 本机库刚写过数据：让「本机库有没有数据」的缓存立刻失效，
    // 否则 dataGet 可能还拿着 30 秒前的 0 行判定继续读云端。
    if (n > 0 && typeof localDataFresh === 'function') localDataFresh();
    return { n: n, err: err, rejected: rejected };
  });
}

/* 自动拉取卡片：开关 / 间隔 / 上次时间 / 立即拉一次（auto-sync.js 提供实现） */
function renderAutoSyncBox(aid, localReady) {
  var box = $('alsAutoBox');
  if (!box) return;
  if (typeof window.autoSyncCfg !== 'function') {
    box.innerHTML = '<div class="hint">自动拉取未加载</div>';
    return;
  }
  var c = window.autoSyncCfg();
  var last = Number(c.lastAt || 0);
  var lastTxt = last ? (new Date(last).toLocaleString('zh-CN', { hour12: false }) +
    (Number(c.lastRows || 0) ? '（补 ' + Number(c.lastRows) + ' 条）' : '（无新增）')) : '还没跑过';
  var opts = [15, 30, 60, 120].map(function (m) {
    return '<option value="' + m + '"' + (Number(c.minutes) === m ? ' selected' : '') + '>每 ' + m + ' 分钟</option>';
  }).join('');
  box.innerHTML =
    '<div class="kv"><span>状态</span><b>' + (c.on ? '<span style="color:var(--win,#2e7d32)">已开启</span>' : '已关闭') + '</b></div>' +
    '<div class="kv"><span>上次拉取</span><b>' + esc(lastTxt) + '</b></div>' +
    (c.lastErr ? '<div class="hint" style="color:var(--brand2,#e24b4a)">上次失败：' + esc(c.lastErr) + '</div>' : '') +
    '<div style="margin:8px 0"><select id="alsAutoMin"' + (c.on ? '' : ' disabled') + '>' + opts + '</select></div>' +
    '<div class="btns" style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<button class="ex-btn' + (c.on ? '' : ' go') + '" id="alsAutoToggle" type="button">' + (c.on ? '关闭自动拉取' : '开启自动拉取') + '</button>' +
      '<button class="ex-btn" id="alsAutoNow" type="button"' + (localReady ? '' : ' disabled') + '>立即拉取一次</button>' +
    '</div>' +
    (localReady ? '' : '<div class="hint">本机内核未启用，自动拉取会一直跳过；先点上面的「启用本机内核」。</div>');

  var tg = $('alsAutoToggle');
  if (tg) tg.onclick = function () {
    var nc = window.autoSyncSave({ on: !c.on });
    renderAutoSyncBox(aid, localReady);
    toast(nc.on ? '已开启自动拉取' : '已关闭自动拉取');
  };
  var mn = $('alsAutoMin');
  if (mn) mn.onchange = function () {
    window.autoSyncSave({ minutes: Number(mn.value) || 30 });
    toast('自动拉取间隔已设为每 ' + mn.value + ' 分钟');
  };
  var nw = $('alsAutoNow');
  if (nw) nw.onclick = function () {
    if (typeof window.autoSyncRun !== 'function') return;
    nw.disabled = true;
    var old = nw.textContent;
    nw.textContent = '拉取中…';
    window.autoSyncRun(true).then(function (r) {
      nw.disabled = false;
      nw.textContent = old;
      if (!r || !r.ok) {
        var why = { off: '自动拉取未开启', busy: '已经在跑了', login: '还没登录站点账号', kernel: '本机内核未启用', noaid: '账号还没绑定同盟', error: '失败' };
        toast('没有拉取：' + (why[r && r.reason] || (r && r.error) || '未知原因'));
        return;
      }
      toast('已拉取：补 ' + r.rows + ' 条');
      renderAutoSyncBox(aid, localReady);
    });
  };
}

/* 存在性对账卡片（sync-recon.js 跑完会回调这里重画） */
function renderReconBox() {
  var box = $('alsReconBox');
  if (!box) return;
  if (typeof window.RECON !== 'function') {
    box.innerHTML = '<div class="hint">对账模块没加载到（热更可能没更全），重开 App 试一次。</div>';
    return;
  }
  var s = null;
  try { s = window.RECON.summary(); } catch (e) { s = null; }
  if (!s) {
    box.innerHTML = '<div class="hint">还没跑过。点下面「立即对账」跑一轮。</div>' +
      '<button class="bigbtn ghost" id="alsReconNow" style="margin-top:8px">立即对账</button>';
  } else {
    var at = '';
    try { at = new Date(Number(s.at) || 0).toLocaleString('zh-CN', { hour12: false }); } catch (e) { at = ''; }
    var rows = window.RECON.tables.map(function (t) {
      var x = (s.tables || {})[t] || {};
      var state;
      if (x.err) {
        state = '<span style="color:var(--brand2,#e24b4a)">' + esc(String(x.err).slice(0, 40)) + '</span>';
      } else if (x.same) {
        state = '<span style="color:var(--win,#2e7d32)">已齐</span>';
      } else if ((Number(x.pulled) || 0) + (Number(x.pushed) || 0)) {
        state = '拉 ' + fmtN(x.pulled) + ' · 推 ' + fmtN(x.pushed);
      } else {
        state = '<span style="color:var(--brand2,#e24b4a)">未对齐</span>';
      }
      return '<div class="kv"><span>' + esc(window.RECON.label(t)) + '</span><b>' +
        '本地 ' + fmtN(x.local || 0) + ' · 云端 ' + fmtN(x.cloud || 0) + ' · ' + state + '</b></div>';
    }).join('');
    box.innerHTML = rows +
      '<div class="hint" style="margin-top:6px">上次 ' + esc(at) +
      '　本轮拉 ' + fmtN(s.pulled) + ' / 推 ' + fmtN(s.pushed) +
      ' / 已齐 ' + (s.same || 0) + '/' + (s.total || 0) + '</div>' +
      (s.bad && s.bad.length
        ? '<div class="hint" style="color:var(--brand2,#e24b4a)">' + esc(s.bad[0]) + '</div>' : '') +
      '<button class="bigbtn ghost" id="alsReconNow" style="margin-top:8px">立即对账</button>';
  }
  var b = $('alsReconNow');
  if (b) b.onclick = function () {
    if (window.RECON.busy()) { toast('上一轮还没跑完，稍等'); return; }
    b.disabled = true;
    b.textContent = '对账中…';
    window.RECON.run({ reason: 'manual' }).then(function (r) {
      if (r && r.ok === false) {
        var why = { 'no-kernel': '本机内核未就绪', busy: '上一轮还在跑', login: '还没登录站点账号' };
        toast('没有对账：' + (why[r.reason] || r.reason || '未知原因'));
      } else {
        toast('对账完成：拉 ' + fmtN(r.pulled) + ' / 推 ' + fmtN(r.pushed));
      }
      renderReconBox();
    }).catch(function (e) {
      toast('对账失败：' + ((e && e.message) || e));
      renderReconBox();
    });
  };
}

function renderAllySync() {
  var box = $('view');
  if (!box) return;
  var st = statusOf();
  if (!(st.serverUrl && st.token)) {
    box.innerHTML = '<div class="card"><b style="font-size:14px">同盟数据同步</b>' +
      '<div class="meta" style="margin:6px 0">同步是从「你账号所在同盟」的云端库里拉数据，需要先登录站点账号。登录后回到本页即可。</div>' +
      '<button class="bigbtn start" id="alsLogin">立即登录</button></div>';
    var lb = $('alsLogin');
    if (lb) lb.onclick = function () { openLoginSheet('allySync'); };
    return;
  }
  box.innerHTML = loadingBox('正在读取云端数据概况…');
  alsRemote('GET', '/api/platform/client/features', null, null, 30).then(function (cf) {
    var aid = Number((cf && cf.allianceId) || 0);
    var nm = (cf && cf.allianceName) || '';
    ALS.aid = aid;
    ALS.name = nm;
    return alsRemote('GET', '/api/platform/sync/status', null, null, 40).then(function (s) {
      alsRender(aid, nm, (s && s.tables) || {}, cf || {});
    });
  }).catch(function (e) {
    box.innerHTML = errBox('读取失败：' + (e.message || e)) +
      '<div class="card"><button class="bigbtn ghost" id="alsRetry">重试</button></div>';
    var b = $('alsRetry');
    if (b) b.onclick = renderAllySync;
  });
}

function alsRender(aid, allyName, tables, cf) {
  var box = $('view');
  var saved = alsState(aid);
  var tbl = saved.tables || {};
  var mode = (appMode() === 'local') ? '单机模式' : '站点模式';
  var localReady = (typeof window.__localIngest === 'function');
  var localCount = alsLocalCounts();   // 必须早于 rows：缺额要按本机真实行数算

  var rows = ALS_TABLES.map(function (x) {
    var c = tables[x.k] || {};
    var cloud = Number(c.rows || 0);
    var books = Number((tbl[x.t] || {}).rows || 0);
    /* 战报 / 成员能直接问本机内核要真实行数，就别用记账数糊弄人：
       记账只是「本轮写了多少」，历史上没落库的话它会一直是 0，
       用户就会看到「云端 729 · 缺 729」而本机明明有 528 条。 */
    var real = (x.local === '战报') ? localCount.battles
      : (x.local === '成员') ? localCount.teams : null;
    var mine = (real == null) ? books : real;
    var gap = Math.max(0, cloud - mine);
    var mineTxt = (real == null) ? ('已同步 ' + num(books)) : ('本机 ' + num(real));
    return '<div class="kv"><span>' + esc(x.lb) + '</span><b>' +
      '<span style="color:var(--sub,#888)">' + mineTxt + ' · 云端 ' + num(cloud) + '</span> · ' +
      '<span style="color:' + (gap ? 'var(--brand2,#e24b4a)' : 'var(--win,#2e7d32)') + '">' +
      (gap ? '缺 ' + num(gap) : '已齐') + '</span></b></div>';
  }).join('');

  var bindTip = aid > 0 ? '' :
    '<div class="card" style="border-left:3px solid var(--brand2,#e24b4a)">' +
      '<b style="font-size:13.5px;color:var(--brand2,#e24b4a)">这个账号还没绑定同盟</b>' +
      '<div class="meta" style="margin:6px 0">云端数据是按同盟库分开存的，账号没绑盟就不知道去哪个库里拉 —— 所以页面一直是空的。' +
      '先绑定你所在的同盟（或凭同盟号申请加入、等管理审核），再回来同步。</div>' +
      '<button class="bigbtn start" id="alsBind">去绑定 / 加入同盟</button></div>';

  // 本机库现在装的是哪个盟的数据：同步前先让人看见，别等混库了才发现
  var own = alsOwner();
  var ownTxt = !localCount.rows
    ? (localCount.ready ? '空库' : '读取中…')
    : (own && Number(own.aid) === Number(aid)
      ? esc(own.name || ('#' + own.aid)) + ' · ' + fmtN(localCount.rows) + ' 条'
      : (own
        ? '<span style="color:var(--brand2,#e24b4a)">' + esc(own.name || ('#' + own.aid)) + ' · ' + fmtN(localCount.rows) + ' 条</span>'
        : '<span style="color:var(--brand2,#e24b4a)">未标记归属 · ' + fmtN(localCount.rows) + ' 条</span>'));

  box.innerHTML =
    '<div id="alsWarn"></div>' +
    '<div class="card"><b style="font-size:14px">同盟数据同步</b>' +
      '<div class="meta" style="margin:6px 0">把云端同盟库里的数据补到这台手机上。云端只按你账号的同盟下发，不会混入别的盟。</div>' +
      '<div class="kv"><span>账号</span><b>' + esc((cf && cf.nickname) || statusOf().siteUser || '已登录') + '</b></div>' +
      '<div class="kv"><span>当前同盟</span><b>' + (aid > 0 ? esc(allyName || ('#' + aid)) : '<span style="color:var(--brand2,#e24b4a)">未绑定</span>') + '</b></div>' +
      '<div class="kv"><span>本机库</span><b>' + ownTxt + '</b></div>' +
      '<div class="kv"><span>运行模式</span><b>' + mode + ' · 本机库' + (localReady ? '可用' : '未就绪') + '</b></div>' +
    '</div>' + bindTip +
    /* 站点模式下内核根本没启动（brain.js 只在 local 模式起 sql.js）：
       以前这里只写「未就绪」就没下文了，用户以为功能坏了。给一键启用。 */
    (localReady ? '' :
      '<div class="card" style="border-left:3px solid var(--brand2,#e24b4a)">' +
        '<b style="font-size:13.5px;color:var(--brand2,#e24b4a)">本机内核未启用</b>' +
        '<div class="meta" style="margin:6px 0">「同步到本机库」需要 App 自带的本机内核（sql.js）。' +
        '当前是<b>站点模式</b>，内核没启动，所以只能看云端、不能往本机写。' +
        '切到<b>单机模式</b>后内核会随 App 启动，本机库可用，同步与自动拉取才会生效。</div>' +
        '<button class="bigbtn start" id="alsEnableKernel">启用本机内核（切到单机模式并重启）</button>' +
        '<div class="hint">切过去之后如果还想让手机连网站取数，可以在「服务环境」里切回站点模式；本机库不会因此被清空。</div>' +
      '</div>') +
    '<div class="card"><b style="font-size:13px">自动拉取</b>' +
      '<div class="meta" style="margin:4px 0 8px">只跑增量（按同步水位补新战报/新名单），不会重搬全量；只在页面可见时执行。</div>' +
      '<div id="alsAutoBox"></div>' +
    '</div>' +
    /* 存在性对账：与上面的「增量」互补 —— 增量只补「新写的」，对账管「到底有没有」 */
    '<div class="card"><b style="font-size:13px">存在性对账（本地 ↔ 云端）</b>' +
      '<div class="meta" style="margin:4px 0 8px">不比新旧，只比<b>有没有</b>：每行按业务编号（战报号、角色ID+名单日期）算进 64 个桶，先比桶摘要（约 2KB），' +
      '不一致才去逐个比编号 —— 云端没有的推上去，本地没有的拉下来。进入 App 跑一轮，之后每 30 分钟一轮。</div>' +
      '<div id="alsReconBox"></div>' +
    '</div>' +
    '<div class="card"><b style="font-size:13px">云端 vs 本机</b>' +
      '<div class="meta" style="margin:4px 0 8px">这里只是行数估算（记账数 / 本机真实行数）。要精确判断哪条有没有，看上面的「存在性对账」。</div>' + rows +
      '<div style="height:8px;background:var(--line,#e6e6e6);border-radius:4px;overflow:hidden;margin:10px 0 4px">' +
        '<div id="alsBar" style="width:0;height:100%;background:var(--brand,#2f9e6e);transition:width .2s"></div></div>' +
      '<div id="alsProgTxt" class="hint" style="margin:0 0 8px">待开始</div>' +
      '<button class="bigbtn start" id="alsRun"' + (aid > 0 ? '' : ' disabled style="opacity:.45"') + '>开始同步</button>' +
      '<button class="bigbtn ghost" id="alsStop" style="margin-top:8px;display:none">停止</button>' +
      '<button class="bigbtn ghost" id="alsRefull" style="margin-top:8px">重新全量（清空进度重搬）</button>' +
      '<div class="hint">点的「重新全量」只清同步进度，不删本机已有数据；已有行会被覆盖，不会重复。</div>' +
      '<div class="hint">首次全量可能要几分钟（战报几万条）。中途可以停止，下次接着上次的位置继续。</div>' +
    '</div>' +
    '<div class="card tight"><b style="font-size:13px">同步日志</b>' +
      '<div id="alsLog" style="max-height:220px;overflow:auto;margin-top:6px"></div></div>';

  var bb = $('alsBind');
  if (bb) bb.onclick = function () { try { openAllianceSheet(); } catch (e) { toast('请在设置里绑定同盟'); } };
  var rb = $('alsRun');
  if (rb) rb.onclick = function () { alsRun(); };
  var sb = $('alsStop');
  if (sb) sb.onclick = function () { ALS.stop = true; alsLog('已请求停止，等当前批结束…'); };
  var rf = $('alsRefull');
  if (rf) rf.onclick = function () {
    if (ALS.running) { toast('正在同步，先停止再重来'); return; }
    alsResetCursors(ALS.aid);
    alsLog('已清空同步进度，从头重搬…');
    alsRun();
  };

  var ek = $('alsEnableKernel');
  if (ek) ek.onclick = function () {
    if (typeof window.enableLocalKernel === 'function') window.enableLocalKernel();
    else toast('这个环境没有本机内核（浏览器调试时不可用）');
  };
  renderAutoSyncBox(aid, localReady);
  renderReconBox();

  // 异步判一下本机库是不是别的盟的：是就先挂警告条，点「开始同步」时还会再确认一次
  alsConflict(aid, allyName).then(function (cf2) {
    var w = $('alsWarn');
    if (!w) return;
    if (!cf2) { w.innerHTML = ''; return; }
    w.innerHTML = '<div class="card" style="border-left:3px solid var(--brand2,#e24b4a)">' +
      '<b style="font-size:13.5px;color:var(--brand2,#e24b4a)">本机库里还有别的同盟的数据</b>' +
      '<div class="meta" style="margin:6px 0">本机库存的是' +
        (cf2.ownerName ? '「<b>' + esc(cf2.ownerName) + '</b>」' : '另一个同盟') + '的数据：战报 ' +
        fmtN(cf2.battles) + ' 条 · 成员 ' + fmtN(cf2.teams) + ' 人；当前同盟是「<b>' +
        esc(allyName || ('#' + aid)) + '</b>」。两个盟的数据混在一个库里，看板、成员、考勤都会串。</div>' +
      '<div class="meta">点「开始同步」会让你确认：<b>确定</b> = 删掉这部分数据再载入云端；<b>取消</b> = 不载入也不删除。</div>' +
      '</div>';
  }).catch(function () { });
}

function alsRun() {
  if (ALS.running || ALS.asking) return;
  if (!ALS.aid) { toast('先绑定同盟'); return; }
  /* 跨盟保护：本机库是别的盟的数据 → 先问一句。
     确定 = 清掉本机业务数据（保留账号/设置）+ 重置同步游标，然后拉云端；
     取消 = 直接返回，不拉任何数据、不动本机库。 */
  ALS.asking = true;
  alsConflict(ALS.aid, ALS.name).then(function (cf) {
    ALS.asking = false;
    if (!cf) { alsStart(); return; }
    alsConfirmWipe(cf, function () {
      var w = alsWipeLocal(ALS.aid, ALS.name);
      if (w && w.ok === false) {
        toast('清理本机数据失败：' + (w.error || '未知原因') + '，已停止同步');
        return;
      }
      alsLog('已删除本机原有的其它同盟数据（清了 ' + Number(w && w.tables || 0) + ' 张表），开始载入云端…');
      alsStart();
    });
  }).catch(function () { ALS.asking = false; alsStart(); });
}

/* 清掉全部同步进度（cursor/since/记账），下次同步从表头重搬。
   用于「进度明明是满的、本机却一条没有」这种已经卡死的情况。 */
function alsResetCursors(aid) {
  var st = alsState(aid);
  st.tables = {};
  st.name = ALS.name || st.name || '';
  alsSave(aid, st);
  return st;
}

function alsStart() {
  if (ALS.running) return;
  /* 🔴 内核没就绪就一个字节都不要拉：以前会跑完整轮全量、把 cursor 推到表尾，
     因为没写入，下次再点同步就从表尾往后找——永远 0 条，看起来像「拉不出来」。 */
  if (typeof window.__localIngest !== 'function') {
    toast('本机内核未就绪：先启用本机内核（切到单机模式）再同步');
    alsLog('本机内核未就绪，已取消同步（没有内核就没有「本机库」可写）。');
    return;
  }
  ALS.running = true;
  ALS.stop = false;
  var saved = alsState(ALS.aid);
  saved.tables = saved.tables || {};
  saved.name = ALS.name || saved.name || '';   // 记账里带上盟名，换盟时能直接说清是哪个盟的数据
  var runBtn = $('alsRun'), stopBtn = $('alsStop');
  if (runBtn) { runBtn.disabled = true; runBtn.textContent = '同步中…'; }
  if (stopBtn) stopBtn.style.display = '';
  var total = ALS_TABLES.length, idx = 0, written = 0, skipped = 0;
  var errs = [];
  var t0 = Date.now();

  function finish() {
    ALS.running = false;
    if (runBtn) { runBtn.disabled = false; runBtn.textContent = '开始同步'; }
    if (stopBtn) stopBtn.style.display = 'none';
    alsProg(total, total, ALS.stop ? '已停止' : (errs.length ? '同步有失败' : '同步完成'));
    alsLog('结束：本次写入 ' + written + ' 条，用时 ' + Math.round((Date.now() - t0) / 1000) + ' 秒' +
      (skipped ? '，跳过 ' + skipped + ' 批' : ''));
    if (errs.length) {
      alsLog('失败：' + errs.slice(0, 3).join('；') + (errs.length > 3 ? (' 等 ' + errs.length + ' 项') : ''));
    }
    // 同步过就把「本机库属于哪个盟」记下来，下次换盟同步才能立刻发现混库
    if (written > 0 || alsLocalCounts().rows > 0) alsSetOwner(ALS.aid, ALS.name);
    toast(ALS.stop ? '已停止同步'
      : (errs.length ? ('同步未完成，写入 ' + written + ' 条（详见日志）')
        : ('同步完成，写入 ' + written + ' 条')));
    if (typeof renderAllySync === 'function' && S && S.view === 'allySync') {
      setTimeout(function () { try { renderAllySync(); } catch (e) { } }, 1200);
    }
    // 【2026-12-10】同步写完 → 立刻重建悬浮窗本机库阵容索引。
    // 清库后第一次全量同步是本命：本机库刚填满，索引必须跟着重导，否则悬浮窗
    // 只显示 5028 帧自带的兵种、补不到真武将名/战法（用户看到的「只显示兵种」）。
    // roster-index 内部有 BUSY 去重，run(true) 跳过 6 小时间隔锁；失败静默。
    if (written > 0 && typeof window.ROSTER_IDX !== 'undefined' && typeof window.ROSTER_IDX.run === 'function') {
      setTimeout(function () { try { window.ROSTER_IDX.run(true); } catch (e) { } }, 1200);
    }
  }

  function nextTable() {
    if (ALS.stop || idx >= total) { finish(); return; }
    var tb = ALS_TABLES[idx];
    var st0 = saved.tables[tb.t] || {};
    var since = Number(st0.since || 0);
    var cursor = Number(st0.cursor || 0);   // bootstrap 的 id 游标
    var cloud = Number(st0.cloud || 0);
    var books = Number(st0.rows || 0);
    /* 自愈：上次全量确实跑完过（有 cursor/cloud）但记账是 0 —— 说明那一轮一条都没落库
       （内核没就绪、或写入报错被吞）。这种状态下 cursor 已经在表尾，再点同步永远 0 条，
       表现就是「点一次同步完成、写入 0 条、缺额一点没变」。这里直接归零重搬一遍。 */
    if (books === 0 && (cursor > 0 || cloud > 0)) {
      alsLog(tb.lb + '：上次全量没有落库，本次从头重搬');
      cursor = 0; since = 0;
    }
    var batches = 0;
    alsProg(idx, total, '正在同步「' + tb.lb + '」…');

    /* ① 全量引导：按 id 分页搬整张表（历史行 sync_seq=0，增量拉不到） */
    function bootBatch() {
      if (ALS.stop) { finish(); return; }
      alsRemote('GET', '/api/platform/sync/bootstrap',
        { table: tb.t, afterId: cursor, limit: 500 }, null, 120
      ).then(function (d) {
        if (!d || !d.ok) throw new Error((d && d.error) || '读取失败');
        var rows = d.rows || [];
        var nextId = Number(d.nextId || cursor);
        var tot = Number(d.total || cloud);
        var mxSeq = Number(d.maxSeq || 0);
        return alsIngest(tb, rows).then(function (res) {
          /* 🔴 内核回执报错 / 被拒：绝不能推进游标，否则这批数据永远拉不到。
             注意 n === 0 不算失败 —— 全是重复行（已入库）本来就返回 0。 */
          if (res.err || res.rejected) {
            skipped++;
            var why = res.rejected ? ('被本机内核拒绝：' + res.rejected) : res.err;
            errs.push(tb.lb + '：' + why);
            alsLog(tb.lb + ' 写入失败（' + why + '），游标停在 ' + num(cursor) + '，下次重试');
            idx++;
            nextTable();
            return;
          }
          cursor = nextId;
          cloud = tot;
          if (mxSeq > since) since = mxSeq;
          written += res.n;
          batches++;
          var prev = saved.tables[tb.t] || {};
          saved.tables[tb.t] = { since: since, cursor: cursor, cloud: cloud,
            rows: Number(prev.rows || 0) + res.n, at: Date.now() };
          alsSave(ALS.aid, saved);
          alsProg(idx, total, '「' + tb.lb + '」全量 ' + num(cursor) + ' / ' + num(cloud));
          if (batches % 10 === 1) {
            alsLog(tb.lb + '：全量 ' + num(cursor) + '/' + num(cloud) + '，本批 ' + num(res.n) + ' 条');
          }
          if (!d.done && rows.length && !ALS.stop) { bootBatch(); return; }
          deltaBatch();
        });
      }).catch(function (e) {
        skipped++;
        alsLog(tb.lb + ' 全量失败：' + (e.message || e));
        errs.push(tb.lb + '：' + (e.message || e));
        idx++;
        nextTable();
      });
    }

    /* ② 增量：按 sync_seq 补全量之后新增/改动的行 */
    function deltaBatch() {
      if (ALS.stop) { finish(); return; }
      alsRemote('GET', '/api/platform/sync/pull',
        { since: since, tables: tb.t, limit: 200, clientId: 'stzb-app-' + ALS.aid }, null, 90
      ).then(function (d) {
        var rows = (d && d.changes && d.changes[tb.k]) || [];
        var dels = (d && d.deletions && d.deletions[tb.k]) || [];
        var mx = 0;
        rows.forEach(function (r) {
          var v = Number(r.syncSeq || 0);
          if (v > mx) mx = v;
        });
        return alsIngest(tb, rows).then(function (res) {
          if (res.err || res.rejected) {
            skipped++;
            var why2 = res.rejected ? ('被本机内核拒绝：' + res.rejected) : res.err;
            errs.push(tb.lb + ' 增量：' + why2);
            alsLog(tb.lb + ' 增量写入失败（' + why2 + '），水位停在 ' + num(since) + '，下次重试');
            idx++;
            nextTable();
            return;
          }
          if (mx > since) since = mx;
          written += res.n;
          var prev = saved.tables[tb.t] || {};
          saved.tables[tb.t] = { since: since, cursor: cursor, cloud: cloud,
            rows: Number(prev.rows || 0) + res.n, at: Date.now() };
          alsSave(ALS.aid, saved);
          if (res.n || dels.length) {
            alsLog(tb.lb + '：增量 ' + num(rows.length) + ' 条，写 ' + num(res.n) +
              (dels.length ? ('，云端删除 ' + dels.length) : ''));
          }
          if (d && d.hasMore && rows.length && !ALS.stop) { deltaBatch(); return; }
          idx++;
          nextTable();
        });
      }).catch(function (e) {
        skipped++;
        alsLog(tb.lb + ' 增量失败：' + (e.message || e));
        errs.push(tb.lb + '：' + (e.message || e));
        idx++;
        nextTable();
      });
    }

    bootBatch();
  }
  nextTable();
}

/* ---------------------------- 数据获取 ---------------------------- */
function renderCapturePage() {
  const st = statusOf();
  let counts = {};
  try { counts = statsMap(); } catch (e) { }
  const total = Object.keys(counts).reduce((a, k) => a + num(counts[k]), 0);
  const rows = Object.keys(counts).map(k =>
    '<div class="kv"><span>' + esc(TYPE_LABEL[k] || k) + '</span><b>' + counts[k] + '</b></div>').join('')
    || '<div class="meta">本机还没有数据</div>';

  $('view').innerHTML =
    '<div class="card"><div class="row"><b style="font-size:13.5px">数据获取状态</b>' +
    '<span style="flex:1"></span><span class="pill ' + (st.running ? 'on' : 'off') + '">' +
    (st.running ? '● 运行中' : (st.requested ? '⚠ 已停止' : '○ 空闲')) + '</span></div>' +
    '<div class="meta">后端 ' + esc(st.serverUrl || '未配置') + '　已捕获 ' + fmtN(total) + ' 条</div></div>' +
    '<button class="bigbtn ' + (st.running ? 'stop' : 'start') + '" id="cpToggle">' +
    (st.running ? '■ 停止获取数据' : '▶ 开始获取数据') + '</button>' +
    '<div class="hint">数据获取只劫持游戏流量，本 App 自身的请求不走隧道，开启后其它应用照常上网。</div>' +
    '<div class="subt">分类计数</div><div class="card tight">' + rows + '</div>' +
    '<button class="bigbtn ghost" id="cpLogs">查看运行日志</button>' +
    '<button class="bigbtn ghost" id="cpSync">重新上报到服务器</button>';

  $('cpToggle').onclick = () => {
    if (st.running) STZB.stopCapture(); else STZB.startCapture();
    setTimeout(renderCapturePage, 900);
  };
  $('cpLogs').onclick = () => setView('logs');
  $('cpSync').onclick = () => {
    try {
      const r = JSON.parse(STZB.syncNow());
      toast(r.ok ? '已加入重传队列' : (r.msg || '重传失败'));
    } catch (e) { toast('重传失败'); }
  };
}

/* ---------------------------- 服务环境 ---------------------------- */
/* 单机模式下没有「服务」可看：业务逻辑就在这个 WebView 里直接函数调用，
   所以这一页展示的是内核形态、库文件、主表行数，以及一次真实调用的耗时。 */
function renderLocalService() {
  const info = (function () { try { return window.__localInfo() || {}; } catch (e) { return {}; } })();
  const st = statusOf();
  const mb = (info.dbBytes || 0) / 1048576;
  const tbl = info.tables || {};
  const row = (k, v) => '<div class="trow"><div class="l"><span class="nm">' + esc(k) +
    '</span></div><div class="r"><span>' + v + '</span></div></div>';

  $('view').innerHTML =
    '<div class="card tight">' +
    kv('运行方式', '<span class="badge on">单机内核</span> 无端口 · 无进程') +
    kv('数据引擎', '与电脑端同一份 server/ 源码，直调函数') +
    kv('数据库', esc(mb.toFixed(2)) + ' MB · /app/data.sqlite') +
    kv('启动耗时', info.bootMs ? (info.bootMs + ' ms') : '—') +
    kv('登录身份', esc(info.user || 'admin')) +
    kv('本机已捕获', fmtN(num(st.total))) +
    '</div>' +
    '<div class="hint">当前是离线模式：数据只在这台手机上，不与网站服务器同步。' +
    '想跟电脑端看同一份数据，切到「站点模式」。</div>' +
    '<button class="bigbtn start" id="svToSite">切到站点模式</button>' +
    '<div class="subt">主表行数</div><div class="card tight">' +
    Object.keys(tbl).map(k => row(k, tbl[k] == null ? '—' : fmtN(tbl[k]))).join('') +
    '</div>' +
    '<div class="subt">自检</div><div id="svBody">' + loadingBox('检测中…') + '</div>' +
    '<button class="bigbtn ghost" id="svAgain">重新检测</button>';

  function check() {
    const box = $('svBody');
    if (box) box.innerHTML = loadingBox('检测中…');
    const t0 = Date.now();
    apiAsync('GET', '/api/health', null, null, 15).then(() => {
      const ms = Date.now() - t0;
      return pGet('/auth/me').then(d => {
        const u = (d && d.user) || d || {};
        const aName = ((d && d.alliance) || u.alliance || {}).name || '';
        // 站长账号没绑同盟，单机模式下直接取第一个，别显示成「—」
        const fill = (name) => {
          const el = $('svBody');
          if (el) el.innerHTML =
            kv('内核调用', '<span style="color:var(--win)">正常 · ' + ms + ' ms</span>') +
            kv('登录身份', esc(u.username || u.name || '—')) +
            kv('所属同盟', esc(name || '—')) +
            kv('耗时构成', '直接函数调用，无网络往返');
        };
        if (aName) { fill(aName); return; }
        return pGet('/alliances').then(list => {
          const arr = Array.isArray(list) ? list : (list && list.items) || [];
          fill((arr[0] && arr[0].name) || '');
        }).catch(() => fill(''));
      });
    }).catch(e => {
      const el = $('svBody');
      if (el) el.innerHTML = kv('内核调用', '<span style="color:var(--brand2)">失败：' + esc(e.message) + '</span>');
    });
  }
  $('svAgain').onclick = check;
  if ($('svToSite')) $('svToSite').onclick = () => switchMode('site');
  check();
}

/** 站点模式：所有业务数据都从网站服务器取。这里展示站点地址、登录身份与连通性。 */
function renderSiteService() {
  const st = statusOf();
  const base = (function () { try { return STZB.serverBase(); } catch (e) { return ''; } })();
  const isLocal = /127\.0\.0\.1|localhost|192\.168\.|10\./.test(st.serverUrl || '');
  $('view').innerHTML =
    '<div class="card tight">' +
    kv('运行方式', '<span class="badge on">站点模式</span> 业务数据直连网站服务器') +
    kv('站点地址', esc(st.serverUrl || '未配置') +
      (isLocal ? ' <span class="badge">本机自建</span>' : ' <span class="badge on">公网</span>')) +
    kv('HTTP 根', esc(base || '—')) +
    kv('登录身份', st.token ? esc(st.siteUser || (st.token.slice(0, 10) + '…')) : '未登录') +
    kv('本机已捕获', fmtN(num(st.total))) +
    '</div>' +
    '<div class="hint">抓到的数据会通过 WebSocket 直接上报到站点，电脑端和手机端看的是同一份库。</div>' +
    '<div class="subt">连通性自检</div><div id="svBody">' + loadingBox('检测中…') + '</div>' +
    '<div class="row" style="gap:8px;margin-top:10px">' +
    '<button class="bigbtn ghost" id="svAgain" style="flex:1;margin:0">重新检测</button>' +
    '<button class="bigbtn ghost" id="svToLocal" style="flex:1;margin:0">切到单机模式</button></div>' +
    '<button class="bigbtn ghost" id="svLogin" style="margin-top:8px">站点账号登录 / 退出</button>';

  function check() {
    const box = $('svBody');
    if (box) box.innerHTML = loadingBox('检测中…');
    if (!cfgReady()) {
      if (box) box.innerHTML = '<div class="hint">还没登录站点：点下面的「站点账号登录」，' +
        '用网站上的账号密码登录一次，之后所有数据都会从服务器取。</div>';
      return;
    }
    const t0 = Date.now();
    apiAsync('GET', '/api/health', null, null, 15).then(() => {
      const ms = Date.now() - t0;
      if (box) box.innerHTML = kv('健康检查', '<span style="color:var(--win)">正常 · ' + ms + ' ms</span>');
      return pGet('/auth/me').then(d => {
        const u = (d && d.user) || d || {};
        const el = $('svBody');
        if (!el) return;
        el.innerHTML += kv('登录身份', esc(u.username || u.name || '—')) +
          kv('所属同盟', esc(((d && d.alliance) || u.alliance || {}).name || '—')) +
          kv('会员等级', esc((d && (d.memberLabel || (d.memberLevel ? ('L' + d.memberLevel) : ''))) || '—')) +
          kv('响应耗时', ms + ' ms');
      }).catch(e => {
        const el = $('svBody');
        if (el) el.innerHTML = kv('健康检查', '<span style="color:var(--win)">正常</span>') +
          kv('登录校验', '<span style="color:var(--brand2)">' + esc(e.message) + '</span>');
      });
    }).catch(e => {
      const el = $('svBody');
      if (el) el.innerHTML = kv('健康检查', '<span style="color:var(--brand2)">失败：' + esc(e.message) + '</span>');
    });
  }
  $('svAgain').onclick = check;
  if ($('svToLocal')) $('svToLocal').onclick = () => switchMode('local');
  if ($('svLogin')) $('svLogin').onclick = () => setView('settings');
  check();
}

/** 切换运行模式（站点 / 单机），切完重载界面让前端按新模式取数。 */
function switchMode(mode) {
  try {
    if (typeof STZB === 'undefined' || !STZB.setMode) { toast('当前环境不支持切换模式'); return; }
    STZB.setMode(mode);
    resetModeCache();
    try { STZB.reloadApp(); } catch (e) { location.reload(); }
  } catch (e) {
    toast('切换失败：' + (e.message || e));
  }
}

function renderService() {
  if (appMode() === 'local') return renderLocalService();
  return renderSiteService();
}

/* ---------------------------- 铺路管理 ----------------------------
   与桌面端 pages/road.py、网页端 platform.js 同一套接口：
   GET/POST /api/platform/road/reports。截图在手机上走原生选图（STZB.pickImage），
   WebView 的 input[type=file] 要额外实现 WebChromeClient，这里不依赖它。 */

/** 站点根地址：页面跑在 file:// 下，凡是要点开服务端文件的链接都得补前缀。 */
function siteBase() {
  try { if (typeof STZB !== 'undefined' && STZB.serverBase) return String(STZB.serverBase()).replace(/\/+$/, ''); } catch (e) {}
  try {
    const u = String((statusOf() || {}).serverUrl || '');
    return u.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '');
  } catch (e) { return ''; }
}

S.road = { list: [], shot: '', shotName: '', form: { grids: '', from: '', to: '' } };

function renderRoad() {
  const f = S.road.form;
  $('view').innerHTML =
    '<div class="card"><b style="font-size:14px">上报铺路</b>' +
    '<div class="meta">把开过的路报给同盟：格数、起止点，可附一张游戏内截图。</div>' +
    '<label>铺路格数</label><input id="rdGrids" type="number" min="0" inputmode="numeric" placeholder="例如 12" value="' + esc(f.grids) + '">' +
    '<label>起点</label><input id="rdFrom" placeholder="从哪里开始" value="' + esc(f.from) + '">' +
    '<label>终点</label><input id="rdTo" placeholder="铺到哪里" value="' + esc(f.to) + '">' +
    '<div class="row" style="margin-top:8px"><button class="mini" id="rdShot">选截图</button>' +
    '<span class="sub2" id="rdShotTip">' + (S.road.shot ? '已选：' + esc(S.road.shotName) : '未选截图（可不填）') + '</span></div>' +
    '<img id="rdPrev" alt="" src="' + esc(S.road.shot) + '" style="' + (S.road.shot ? 'display:block;' : 'display:none;') + 'max-width:100%;margin-top:8px;border:1px solid var(--line)">' +
    '<button class="bigbtn start" id="rdSend">提交铺路</button></div>' +
    '<div class="subt">同盟最近上报</div><div id="rdList">' + loadingBox('读取…') + '</div>';

  // 敲的字即时存回 S.road.form：提交成功或重新进入都会重建这段 DOM，
  // 不存的话用户填的起止点会被一次重渲染抹掉。
  [['rdGrids', 'grids'], ['rdFrom', 'from'], ['rdTo', 'to']].forEach(pair => {
    const el = $(pair[0]); if (el) el.oninput = () => { f[pair[1]] = el.value; };
  });

  $('rdShot').onclick = () => {
    if (typeof STZB === 'undefined' || !STZB.pickImage) { toast('当前环境不支持选图'); return; }
    window.__roadShotCb = (dataUrl, name) => {
      if (!dataUrl) { toast('未选择截图，仍用原来的'); return; }   // 取消选择别把已挑的图清掉
      S.road.shot = dataUrl; S.road.shotName = name || '游戏截图.jpg';
      const tip = $('rdShotTip'); if (tip) tip.textContent = '已选：' + S.road.shotName;
      const img = $('rdPrev');
      if (img) { img.src = S.road.shot; img.style.display = 'block'; }
    };
    try { STZB.pickImage(); toast('请选择截图'); } catch (e) { toast('打开图片选择器失败'); }
  };

  $('rdSend').onclick = () => {
    const grids = Number($('rdGrids').value) || 0;
    if (!grids) { toast('请填写铺路格数'); return; }
    const body = {
      grids,
      fromPlace: ($('rdFrom').value || '').trim(),
      toPlace: ($('rdTo').value || '').trim(),
      screenshot: S.road.shot || '',
    };
    $('rdSend').disabled = true;
    pPost('/road/reports', body, 30)
      .then(() => {
        toast('铺路已上报');
        S.road.shot = ''; S.road.shotName = '';
        S.road.form = { grids: '', from: '', to: '' };
        renderRoad();
      })
      .catch(e => { $('rdSend').disabled = false; toast('上报失败：' + (e.message || e)); });
  };

  loadRoadList();
}

function loadRoadList() {
  pGet('/road/reports', null, 30).then(d => {
    const arr = Array.isArray(d) ? d : (d && (d.items || d.data)) || [];
    S.road.list = arr;
    const box = $('rdList');
    if (!box) return;
    box.innerHTML = arr.length ? arr.map(r => {
      const g = Number(r.grids || 0) || 0;
      const shot = r.screenshotPath || r.screenshot_path || '';
      // 服务端存的是相对路径，页面跑在 file:// 下必须补上站点前缀才点得开
      const shotUrl = !shot ? '' : (/^https?:\/\//.test(shot) ? shot : (siteBase() + shot));
      return '<div class="card tight">' +
        '<div class="row"><b style="font-size:13px">' + esc(r.memberName || r.member_name || '成员') +
        ' · ' + g + ' 格</b><span style="flex:1"></span>' +
        '<span class="sub2">' + esc(r.createdAt || r.created_at || '') + '</span></div>' +
        '<div class="meta">' + esc(r.fromPlace || r.from_place || '—') + ' → ' +
        esc(r.toPlace || r.to_place || '—') + '</div>' +
        (shotUrl ? '<div class="row" style="margin-top:5px"><a class="mini" href="' + esc(shotUrl) +
          '" target="_blank" rel="noopener">查看截图</a></div>' : '') +
        '</div>';
    }).join('') : '<div class="hint">还没有铺路上报记录</div>';
  }).catch(e => {
    const box = $('rdList');
    if (box) box.innerHTML = '<div class="hint">读取失败：' + esc(e.message) + '</div>';
  });
}

/* =========================================================================
   2026-11-24 新增：网页端有、安卓端缺的功能页
   坐标面板披露 / 全服队伍概览 / 成员档案 / 教程 / 监视器
   数据来源与服务端接口完全一致（/game/* 与 /api/platform/*），不做本地另算。
   ========================================================================= */

/* ---------------------------- 坐标面板披露（主公簿全字段） ---------------------------- */
S.coord = { kw: '', open: '', rows: [], teams: {} };
var COORD_SKIP = ['id', 'rawJson', 'office', 'officeId', 'allianceName'];
var COORD_LABELS = {
  serviceId: '当前游戏服务', roleName: '角色名称', roleId: '数字 ID', indexXy: '主城坐标', fenName: '分城',
  fashion: '风尚值', popularity: '人气值', likes: '点赞数量', intro: '主页介绍',
  birthday: '生日', gender: '性别', school: '学校', family: '家族', unionName: '同盟',
  officeName: '官职', groupName: '分组', serverName: '区服', power: '势力值', loginDays: '登录天数',
  maxSeasonKill: '最高赛季灭敌', maxWu: '历史最高武勋', maxPower: '历史最高势力值',
  seasonCount: '赛季参与数', maxSiege: '最高赛季攻城', maxKillTeam: '最高赛季灭敌队伍',
  maxDemolish: '最高赛季拆除值', scenicCount: '永久点亮名胜数量', achievementCount: '成就完成次数',
  updateTime: '最近更新'
};
function coordOffice(d) {
  if (d.officeName) return d.officeName;
  if (Number(d.officeId) > 0) return '官职 #' + d.officeId + '（名称未登记）';
  return d.office || '';
}
function coordFields(d) {
  var html = '';
  Object.keys(d || {}).forEach(function (k) {
    if (COORD_SKIP.indexOf(k) >= 0) return;
    var v = d[k];
    if (k === 'unionName') v = d.unionName || d.allianceName;
    if (k === 'officeName') v = coordOffice(d);
    html += kv(COORD_LABELS[k] || k, esc(fmt(v)));
  });
  return html;
}
function coordTeamHtml(name) {
  var e = S.coord.teams[name];
  if (!e) return '<div class="hint">正在从同盟战报取队伍…</div>';
  if (e.error) return '<div class="hint">' + esc(e.error) + '</div>';
  var teams = e.teams || [];
  if (!teams.length) return '<div class="hint">同盟战报里没有这个玩家的队伍。</div>';
  return teams.map(function (t, i) {
    var hs = (t.heroes || []).map(function (h) {
      return esc(h.name || '') + ' ' + esc((h.skills || []).join('/'));
    }).join(' · ');
    return '<div class="card tight" style="margin:6px 0"><div class="row"><b style="font-size:12.5px">队伍 ' + (i + 1) + '</b>' +
      '<span style="flex:1"></span><span class="sub2">' + esc(t.timeStr || t.time_str || '') + '</span></div>' +
      '<div class="meta">' + (hs || '—') + '</div></div>';
  }).join('');
}
function coordLoadTeams(name) {
  if (!name || S.coord.teams[name]) return;
  S.coord.teams[name] = { loading: true };
  gGet('/game/playerTeams', { role: name }, 25).then(function (d) {
    S.coord.teams[name] = d || {};
    var box = document.getElementById('coordTeams');
    if (box && S.coord.open === name) box.innerHTML = coordTeamHtml(name);
  }).catch(function (e) {
    S.coord.teams[name] = { error: e && e.status === 404
      ? '同盟战报里还没有这个玩家的队伍记录（拉一次同盟战报就会补上）'
      : ('队伍读取失败：' + (e.message || e)) };
    var box = document.getElementById('coordTeams');
    if (box && S.coord.open === name) box.innerHTML = coordTeamHtml(name);
  });
}
function renderCoordPanel() {
  var box = $('view'); if (!box) return;
  box.innerHTML = loadingBox('读取主公簿数据…');
  gGet('/game/profiles', null, 30).then(function (rows) {
    if (!Array.isArray(rows)) rows = [];
    if (!rows.length) {
      return gGet('/game/home', null, 20).then(function (one) { return (one && one.roleId) ? [one] : []; }).catch(function () { return []; });
    }
    return rows;
  }).then(function (rows) {
    S.coord.rows = rows || [];
    drawCoordPanel();
  }).catch(function (e) {
    if (e && e.status === 401) { box.innerHTML = '<div class="empty">还没有登录。<br>坐标面板披露读取的是站内主公簿数据，先在「账号」页登录。</div>'; return; }
    box.innerHTML = errBox('读取失败：' + (e.message || e));
  });
}
function drawCoordPanel() {
  var box = $('view'); if (!box) return;
  var rows = S.coord.rows || [];
  var kw = String(S.coord.kw || '').toLowerCase();
  var list = rows.filter(function (d) {
    if (!kw) return true;
    return [d.roleName, d.unionName, d.allianceName, d.groupName, d.indexXy, d.officeName, d.serverName]
      .some(function (v) { return String(v || '').toLowerCase().indexOf(kw) >= 0; });
  });
  // 【性能】大数据只渲染前 N 条 + 搜索防抖，避免一次生成上千 DOM 卡死 WebView。
  var PAGE = 200;
  var shown = Math.min(PAGE, Math.max(PAGE, Number(S.coord.limit || PAGE)));
  var slice = list.slice(0, shown);
  var head = '<input id="coordKw" placeholder="搜索玩家名 / 同盟 / 分组 / 坐标" value="' + esc(S.coord.kw || '') + '" />' +
    '<div class="stats">' + statCard('角色数', rows.length, '人') + statCard('匹配', list.length, '人') +
    statCard('最近更新', (rows[0] && (rows[0].updateTime || '—')) || '—', '') + '</div>' +
    (list.length > shown ? '<div class="hint" id="coordMoreTip">已显示 ' + shown + '/' + list.length + ' 人，往下有「加载更多」</div>' : '');
  if (!list.length) {
    box.innerHTML = head + (rows.length
      ? '<div class="empty">没有匹配「' + esc(S.coord.kw) + '」的玩家</div>'
      : '<div class="empty">暂无主公簿数据<br>在游戏里打开任意玩家的主公簿，数据端就会入库。</div>');
  } else {
    box.innerHTML = head + slice.map(function (d) {
      var open = S.coord.open === String(d.roleId);
      var name = d.roleName || d.roleId || '';
      return '<div class="card tight" data-role="' + esc(d.roleId) + '">' +
        '<div class="row"><b style="font-size:13.5px">' + esc(name) + '</b>' +
        '<span class="sub2">#' + esc(d.roleId) + '</span><span style="flex:1"></span>' +
        '<span class="tag">' + esc(fmt(d.indexXy)) + '</span></div>' +
        '<div class="row" style="margin-top:4px"><span class="sub2">同盟 ' + esc(fmt(d.unionName || d.allianceName)) +
        ' · 官职 ' + esc(fmt(coordOffice(d))) + ' · 势力 ' + esc(fmtN(d.power)) + '</span></div>' +
        '<div class="row" style="margin-top:2px"><span class="sub2">最高武勋 ' + esc(fmtN(d.maxWu)) +
        ' · 拆除 ' + esc(fmtN(d.maxDemolish)) + ' · 登录 ' + esc(fmt(d.loginDays)) + ' 天 · ' + esc(fmt(d.updateTime)) + '</span></div>' +
        (open ? '<div class="card tight" style="margin-top:8px">' + coordFields(d) + '</div>' +
          '<div class="subt" style="margin-top:6px">该玩家队伍 <span class="sub2">来源同盟战报 · 同名武将以最新一封为准</span></div>' +
          '<div id="coordTeams">' + coordTeamHtml(name) + '</div>' : '') +
        '</div>';
    }).join('') +
    (list.length > shown
      ? '<button class="bigbtn ghost" id="coordMore" style="width:100%;margin-top:8px">加载更多（已显示 ' + shown + '/' + list.length + '）</button>'
      : '');
    var moreBtn = $('coordMore');
    if (moreBtn) moreBtn.onclick = function () {
      S.coord.limit = shown + PAGE;
      drawCoordPanel();
      var box2 = $('view'); if (box2) box2.scrollTop = box2.scrollHeight;
    };
    box.querySelectorAll('[data-role]').forEach(function (el) {
      el.onclick = function () {
        var r = el.getAttribute('data-role');
        S.coord.open = (S.coord.open === r) ? '' : r;
        var hit = (S.coord.rows || []).filter(function (x) { return String(x.roleId) === r; })[0] || {};
        if (S.coord.open) coordLoadTeams(hit.roleName || '');
        drawCoordPanel();
      };
    });
  }
  var input = $('coordKw');
  if (input) {
    var _kwTimer = null;
    input.oninput = function () {
      S.coord.kw = input.value;
      S.coord.limit = PAGE;                // 换关键词回到第一页，避免渲染量越积越大
      // 【性能】防抖 180ms：连续输入不再每次重绘整页（大数据下这是主要卡顿源）
      if (_kwTimer) clearTimeout(_kwTimer);
      var val = S.coord.kw;
      _kwTimer = setTimeout(function () {
        drawCoordPanel();
        var f = $('coordKw');
        if (f) { f.focus(); try { f.setSelectionRange(val.length, val.length); } catch (e) {} }
      }, 180);
    };
  }
}

/* ---------------------------- 全服队伍概览 ---------------------------- */
S.st = { kw: '', min: '5', minWin: '', sort: 'battles', open: '', teams: [], totals: null };
function renderServerTeams() {
  var box = $('view'); if (!box) return;
  var s = S.st;
  box.innerHTML =
    '<input id="stKw" placeholder="武将 / 战法模糊搜索" value="' + esc(s.kw) + '" />' +
    '<div class="row" style="gap:6px;margin:6px 0">' +
      '<input id="stMin" type="number" placeholder="最少场次" value="' + esc(s.min) + '" style="flex:1" />' +
      '<input id="stWin" type="number" placeholder="胜率≥%" value="' + esc(s.minWin) + '" style="flex:1" />' +
    '</div>' +
    '<div class="chips">' + [['battles', '出场次数'], ['winRate', '胜率'], ['troops', '平均兵力'], ['level', '平均等级'], ['recent', '最近出场']]
      .map(function (x) { return '<span class="chip' + (s.sort === x[0] ? ' on' : '') + '" data-sort="' + x[0] + '">' + x[1] + '</span>'; }).join('') + '</div>' +
    '<div id="stBody">' + loadingBox('汇总全服队伍…') + '</div>';
  box.querySelectorAll('[data-sort]').forEach(function (el) {
    el.onclick = function () { S.st.sort = el.getAttribute('data-sort'); loadServerTeams(); };
  });
  var kw = $('stKw');
  if (kw) kw.onchange = function () { S.st.kw = kw.value.trim(); loadServerTeams(); };
  var mn = $('stMin'); if (mn) mn.onchange = function () { S.st.min = mn.value; loadServerTeams(); };
  var wn = $('stWin'); if (wn) wn.onchange = function () { S.st.minWin = wn.value; loadServerTeams(); };
  loadServerTeams();
}
function loadServerTeams() {
  var body = $('stBody'); if (body) body.innerHTML = loadingBox('汇总全服队伍…');
  pGet('/server-teams', {
    keyword: S.st.kw || '', minBattles: S.st.min || '', minWinRate: S.st.minWin || '',
    sort: S.st.sort || 'battles', limit: 60
  }, 45).then(function (d) {
    S.st.teams = (d && d.teams) || [];
    S.st.totals = (d && d.totals) || null;
    drawServerTeams();
  }).catch(function (e) {
    if (body) body.innerHTML = errBox('读取失败：' + (e.message || e));
  });
}
function drawServerTeams() {
  var body = $('stBody'); if (!body) return;
  var list = S.st.teams || [], t = S.st.totals || {};
  if (!list.length) {
    body.innerHTML = '<div class="empty">全服还没有符合条件的队伍<br>提高场次样本或换个关键词试试。</div>';
    return;
  }
  body.innerHTML = '<div class="stats">' + statCard('队伍组合', t.teams || list.length, '支') +
    statCard('战报', t.battles || 0, '封') + statCard('同盟', t.alliances || 0, '个') + '</div>' +
    list.map(function (x) {
      var open = S.st.open === x.key;
      var tac = (x.tactics || []).map(function (h) {
        return '<div class="sub2">' + esc(h.posName || '') + ' ' + esc(h.name) + (h.level ? ' Lv.' + h.level : '') +
          '：' + esc((h.skills || []).join(' / ')) + '</div>';
      }).join('');
      return '<div class="card tight" data-key="' + esc(x.key) + '">' +
        '<div class="row"><b style="font-size:13px">#' + esc(x.rank) + ' ' + esc(x.display) + '</b>' +
        '<span style="flex:1"></span><span class="tag">' + esc(x.battles) + ' 场</span></div>' +
        '<div class="row" style="margin-top:3px"><span class="sub2">胜率 ' + esc(x.winRate) + '% · 均兵力 ' +
        esc(fmtN(x.avgTroops)) + ' · 均等级 ' + esc(x.avgLevel) + ' · ' + esc(x.players) + ' 人用过</span></div>' +
        (open ? tac + '<div class="sub2" style="margin-top:4px">战法配置 ' + esc(x.variantCount || 1) + ' 种 · 最近 ' + esc(x.lastTime || '') + '</div>' : '') +
        '<div class="row" style="gap:6px;margin-top:6px"><span style="flex:1"></span>' +
          '<button class="mini" data-stmatch="' + esc(x.key) + '">阵容对位</button>' +
          '<button class="mini" data-stimp="' + esc(x.key) + '">导入模拟</button></div>' +
        '</div>';
    }).join('');
  body.querySelectorAll('[data-key]').forEach(function (el) {
    el.onclick = function () {
      var k = el.getAttribute('data-key');
      S.st.open = (S.st.open === k) ? '' : k;
      drawServerTeams();
    };
  });
  body.querySelectorAll('[data-stmatch]').forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      stShowMatchup(b.getAttribute('data-stmatch'));
    };
  });
  body.querySelectorAll('[data-stimp]').forEach(function (b) {
    b.onclick = function (ev) {
      ev.stopPropagation();
      var t = (S.st.teams || []).filter(function (x) { return x.key === b.getAttribute('data-stimp'); })[0];
      if (t) stImport(t.heroes, t.display, 'A');
    };
  });
}

/* 全服队伍：阵容对位下钻（谁打得过它 / 它打得过谁） */
function stShowMatchup(key) {
  var mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 90;
  mask.innerHTML = '<div style="position:fixed;left:0;right:0;bottom:0;top:10vh;background:var(--surface);' +
    'border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);display:flex;flex-direction:column;z-index:91">' +
    '<div style="padding:11px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px">' +
    '<b style="font-size:13px;flex:1">阵容对位</b><button class="mini" data-x="1">关闭</button></div>' +
    '<div id="stMxBox" style="flex:1;overflow:auto;padding:10px">' + loadingBox('读取对位…') + '</div></div>';
  document.body.appendChild(mask);
  mask.querySelector('[data-x]').onclick = function () { try { document.body.removeChild(mask); } catch (e) {} };

  pGet('/server-teams/matchup', { key: key, minBattles: 2 }, 60).then(function (d) {
    var box = mask.querySelector('#stMxBox');
    var t = (d && d.team) || {};
    var list = (d && d.counters) || [];
    var h = '<div class="card tight"><div class="row"><b style="font-size:12.5px">' + esc(t.display || '该队伍') + '</b>' +
      '<span style="flex:1"></span><span class="meta">' + esc(t.battles || 0) + ' 场 · 胜率 ' + (Number(t.winRate) || 0).toFixed(1) + '%</span></div>' +
      '<div class="meta">全服范围内与它交手最多的队伍，胜率是该对手打它时的胜率</div></div>';
    if (!list.length) { box.innerHTML = h + '<div class="empty">还没有足够样本的对位</div>'; return; }
    h += '<div class="subt">对手（' + list.length + '）</div><div class="card tight">';
    list.forEach(function (c, i) {
      h += '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
        '<div class="row"><b style="font-size:12px">' + esc(c.display) + '</b><span style="flex:1"></span>' +
          '<span class="meta">' + esc(c.battles) + ' 场</span>' +
          '<b style="margin-left:6px;color:' + (Number(c.winRate) >= 50 ? '#c53030' : '#3a9d5d') + '">' + (Number(c.winRate) || 0).toFixed(1) + '%</b></div>' +
        '<div class="row" style="margin-top:3px"><span class="meta" style="flex:1">均兵 ' + fmtN(c.avgTroops) + ' · 均 Lv.' + esc(c.avgLevel) + '</span>' +
          '<button class="mini" data-mximp="' + i + '">导入为敌方</button></div></div>';
    });
    h += '</div>';
    box.innerHTML = h;
    box.querySelectorAll('[data-mximp]').forEach(function (b) {
      b.onclick = function () {
        var c = list[num(b.getAttribute('data-mximp'))];
        stImportPair(t.heroes, c.heroes, t.display, c.display);
      };
    });
  }).catch(function (e) {
    mask.querySelector('#stMxBox').innerHTML = errBox('读取失败：' + (e.message || e));
  });
}

function stUnitRows(heroes) {
  return (heroes || []).map(function (h) {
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

function stImport(heroes, name, side) {
  stImportSend({ teams: (function () { var o = {}; o[side || 'A'] = { name: name || '队伍', heroes: stUnitRows(heroes) }; return o; })() });
}
function stImportPair(our, enemy, ourName, enemyName) {
  stImportSend({ teams: { A: { name: ourName || '我方', heroes: stUnitRows(our) }, B: { name: enemyName || '敌方', heroes: stUnitRows(enemy) } } });
}
function stImportSend(payload) {
  payload.token = 'st-' + Date.now();
  setView('sim');
  var tries = 0;
  (function send() {
    var f = document.getElementById('simEmbedFrame');
    if (f && f.contentWindow) {
      try { f.contentWindow.postMessage({ type: 'stzb-import-team', payload: payload }, '*'); } catch (e) {}
    }
    if (tries++ < 12) setTimeout(send, 500);
  })();
  toast('正在导入模拟器…');
}

/* ---------------------------- 成员档案 ---------------------------- */
S.mf = { kw: '', rows: [], seasonStart: '' };
function renderMemberFile() {
  var box = $('view'); if (!box) return;
  var cf = (typeof CF !== 'undefined') ? CF : null;
  var aid = Number((cf && (cf.allianceId || cf.alliance_id)) || 0) || Number(localStorage.getItem('stzbDbAid') || 0) || 0;
  if (!aid) {
    box.innerHTML = '<div class="empty">还没有加入同盟。<br>加入或绑定同盟后，这里会显示本赛季翻地、武勋、铺路与攻城数据。</div>';
    return;
  }
  box.innerHTML = '<input id="mfKw" placeholder="搜索成员 / 分组 / 备注" value="' + esc(S.mf.kw) + '" />' +
    '<div id="mfBody">' + loadingBox('加载成员档案…') + '</div>';
  var kw = $('mfKw');
  if (kw) {
    var _mfTimer = null;
    kw.oninput = function () {
      S.mf.kw = kw.value;
      if (_mfTimer) clearTimeout(_mfTimer);
      _mfTimer = setTimeout(drawMemberFile, 180);   // 输入防抖，避免每个字全量重绘
    };
  }
  pGet('/alliances/' + aid + '/member-files', null, 40).then(function (d) {
    S.mf.rows = (d && (d.rows || d)) || [];
    S.mf.seasonStart = (d && d.seasonStart) || '';
    drawMemberFile();
  }).catch(function (e) {
    var b = $('mfBody'); if (b) b.innerHTML = errBox('读取失败：' + (e.message || e));
  });
}
function drawMemberFile() {
  var body = $('mfBody'); if (!body) return;
  var rows = S.mf.rows || [];
  var kw = String(S.mf.kw || '').toLowerCase();
  var list = rows.filter(function (r) {
    if (!kw) return true;
    return [r.name, r.group, r.rank, r.selfNote, r.intro].some(function (v) {
      return String(v || '').toLowerCase().indexOf(kw) >= 0;
    });
  }).sort(function (a, b) { return (Number(b.seasonScore) || 0) - (Number(a.seasonScore) || 0); });
  if (!list.length) { body.innerHTML = '<div class="empty">没有成员数据</div>'; return; }
  body.innerHTML = '<div class="stats">' + statCard('成员', rows.length, '人') +
    statCard('赛季起点', S.mf.seasonStart || '—', '') + '</div>' +
    list.map(function (r) {
      return '<div class="card tight">' +
        '<div class="row"><b style="font-size:13px">' + esc(r.name) + '</b>' +
        (r.group ? '<span class="tag">' + esc(r.group) + '</span>' : '') +
        '<span style="flex:1"></span><span class="sub2">' + esc(r.rank || '成员') + '</span></div>' +
        '<div class="row" style="margin-top:3px"><span class="sub2">翻地 ' + esc(fmtN(r.flipped)) +
        ' · 武勋 ' + esc(fmtN(r.wu)) + ' · 铺路 ' + esc(fmtN(r.roadTasks)) + ' · 攻城 ' + esc(fmtN(r.siegeCount)) + '</span></div>' +
        '<div class="row" style="margin-top:2px"><span class="sub2">赛季翻地 ' + esc(fmtN(r.seasonFlipped)) +
        ' · 赛季武勋 ' + esc(fmtN(r.seasonWu)) + ' · 贡献 ' + esc(fmtN(r.seasonScore)) + '</span></div>' +
        ((r.selfNote || r.intro) ? '<div class="meta">' + esc(r.selfNote || '') + (r.intro ? ' · ' + esc(r.intro) : '') + '</div>' : '') +
        '</div>';
    }).join('');
}

/* ---------------------------- 教程 ---------------------------- */
function renderTutorial() {
  var box = $('view'); if (!box) return;
  var items = [
    ['第一步 · 登录', '在「账号」页用站内账号或站内数字 ID 登录，登录后所有数据按你的会员等级放行。'],
    ['第二步 · 绑定 / 加入同盟', '已加入同盟的账号会自动按本盟查询；绑定同盟需要同盟会员（注册礼 7 天可在订阅页免费激活）。'],
    ['第三步 · 开始获取数据', '数据端（抓包端）打开后点「开始获取数据」，在游戏里打开主公簿 / 同盟成员 / 战报页，数据会自动入库。'],
    ['第四步 · 看数据', '概览 / 战报查询 / 同盟成员 / 队伍查询 / 坐标面板披露都是从同一份入库数据里读的，不用重复配置。'],
    ['常见问题', '刚开的号看不到数据：先在游戏里把对应页面点开一次；成员只有自己：抓包名单按快照日期分组，切换日期或刷新即可。']
  ];
  box.innerHTML = '<div class="card"><b style="font-size:14px">使用教程</b>' +
    '<div class="meta">新手四步：登录 → 入盟 → 开始获取数据 → 看数据</div></div>' +
    items.map(function (x) {
      return '<div class="card tight"><b style="font-size:13px">' + esc(x[0]) + '</b><div class="meta" style="margin-top:4px">' + esc(x[1]) + '</div></div>';
    }).join('') +
    '<button class="bigbtn ghost" id="tutSite">在网页端打开完整教程</button>';
  var b = $('tutSite');
  if (b) b.onclick = function () {
    try { var r = JSON.parse(STZB.openPortal()); if (r && r.ok === false) toast(r.msg || '打开失败'); } catch (e) { toast('打开失败'); }
  };
}

/* ---------------------------- 监视器（本机倒计时 / 资源 / 闹钟） ---------------------------- */
var MON_KEY = 'stzb.monitor.v1';
function monLoad() {
  if (S.mon) return S.mon;
  var d = null;
  try { d = JSON.parse(localStorage.getItem(MON_KEY) || 'null'); } catch (e) { d = null; }
  if (!d || typeof d !== 'object') d = { builds: [], alarms: [], res: [
    { k: '木材', cur: 0, rate: 0 }, { k: '铁料', cur: 0, rate: 0 },
    { k: '石料', cur: 0, rate: 0 }, { k: '粮草', cur: 0, rate: 0 }] };
  S.mon = d;
  return d;
}
function monSave() { try { localStorage.setItem(MON_KEY, JSON.stringify(S.mon || {})); } catch (e) {} }
function monLeft(ms) {
  if (ms <= 0) return '已结束';
  var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  s = s % 60;
  return (h ? h + ' 时 ' : '') + (m ? m + ' 分 ' : '') + s + ' 秒';
}
/* 监视器定时器只属于监视器页。以前离开页面后定时器还在跑，
   paint() 发现 #view 里没有 #monLive，就把倒计时/闹钟/资源表单整段塞进
   当前页面（典型症状：进「行军监控」后下面多出一截监视器）。统一在这里停。 */
function stopMonitorTimer() {
  if (window.__monTimer) { clearInterval(window.__monTimer); window.__monTimer = 0; }
}
function renderMonitor() {
  var box = $('view'); if (!box) return;
  var m = monLoad();
  stopMonitorTimer();
  function paint() {
    // 不在监视器页（或已退回工具页/主页）时立刻停，绝不能写别的视图
    if (typeof S === 'undefined' || S.view !== 'monitor' || !DETAIL) { stopMonitorTimer(); return; }
    var box = $('view'); if (!box) { stopMonitorTimer(); return; }
    var m2 = monLoad();
    var builds = m2.builds || [];
    var bHtml = builds.length ? builds.map(function (b, i) {
      var left = b.end - Date.now();
      return '<div class="card tight"><div class="row"><b style="font-size:13px">' + esc(b.name) + '</b>' +
        '<span style="flex:1"></span><span class="tag">' + esc(monLeft(left)) + '</span>' +
        '<span class="mini" data-del="' + i + '" style="margin-left:8px;color:var(--brand2)">删除</span></div></div>';
    }).join('') : '<div class="hint">还没有倒计时</div>';
    var aHtml = (m2.alarms || []).length ? m2.alarms.map(function (a, i) {
      return '<div class="card tight"><div class="row"><b style="font-size:13px">' + esc(a.name) + '</b>' +
        '<span style="flex:1"></span><span class="tag">' + esc(monLeft(a.end - Date.now())) + '</span>' +
        '<span class="mini" data-adm="' + i + '" style="margin-left:8px;color:var(--brand2)">删除</span></div></div>';
    }).join('') : '<div class="hint">还没有闹钟</div>';
    var rHtml = (m2.res || []).map(function (r, i) {
      return '<div class="row" style="align-items:center;gap:6px;margin:4px 0"><span class="sub2" style="width:44px">' + esc(r.k) + '</span>' +
        '<input data-res="' + i + '" data-f="cur" type="number" value="' + esc(r.cur || 0) + '" style="flex:1" />' +
        '<input data-res="' + i + '" data-f="rate" type="number" value="' + esc(r.rate || 0) + '" style="flex:1" placeholder="每小时" /></div>';
    }).join('') + '<div class="hint">填当前数量与每小时产量，保存后按产量换算 1 小时 / 8 小时后的数量。</div>' +
      '<div class="card tight">' + (m2.res || []).map(function (r) {
        var c = Number(r.cur) || 0, p = Number(r.rate) || 0;
        return kv(r.k + ' · 1 小时', fmtN(c + p)) + kv(r.k + ' · 8 小时', fmtN(c + p * 8));
      }).join('') + '</div>';

    if (!box.querySelector('#monLive')) {
      box.innerHTML =
        '<div class="card"><b style="font-size:14px">监视器</b><div class="meta">本机倒计时与闹钟，关掉页面也会按时间继续计时；数据只存本机。</div></div>' +
        '<div class="subt">建设 / 政令倒计时</div>' +
        '<div class="row" style="gap:6px"><input id="monName" placeholder="建筑 / 政令名称" style="flex:2" />' +
        '<input id="monMin" type="number" placeholder="分钟" style="flex:1" />' +
        '<button class="mini" id="monAdd">开始</button></div>' +
        '<div id="monBuilds"></div>' +
        '<div class="subt">任务闹钟</div>' +
        '<div class="row" style="gap:6px"><input id="almName" placeholder="提醒事项" style="flex:2" />' +
        '<input id="almMin" type="number" placeholder="分钟后" style="flex:1" />' +
        '<button class="mini" id="almAdd">添加</button></div>' +
        '<div id="monAlarms"></div>' +
        '<div class="subt">资源计算</div>' + '<div id="monRes"></div>' +
        '<button class="bigbtn ghost" id="monSave">保存资源数据</button>' +
        '<div id="monLive" style="display:none"></div>';
      var add = $('monAdd');
      if (add) add.onclick = function () {
        var nm = ($('monName').value || '').trim() || '未命名';
        var mins = Number($('monMin').value) || 0;
        if (mins <= 0) { toast('填分钟数'); return; }
        m2.builds = m2.builds || []; m2.builds.push({ name: nm, end: Date.now() + mins * 60000 });
        monSave(); renderMonitor();
      };
      var aadd = $('almAdd');
      if (aadd) aadd.onclick = function () {
        var nm = ($('almName').value || '').trim() || '提醒';
        var mins = Number($('almMin').value) || 0;
        if (mins <= 0) { toast('填分钟数'); return; }
        m2.alarms = m2.alarms || []; m2.alarms.push({ name: nm, end: Date.now() + mins * 60000, fired: false });
        monSave(); renderMonitor();
      };
      var sv = $('monSave');
      if (sv) sv.onclick = function () {
        (m2.res || []).forEach(function (r, i) {
          var c = document.querySelector('[data-res="' + i + '"][data-f="cur"]');
          var p = document.querySelector('[data-res="' + i + '"][data-f="rate"]');
          r.cur = Number(c && c.value) || 0; r.rate = Number(p && p.value) || 0;
        });
        monSave(); toast('已保存'); renderMonitor();
      };
    }
    var bb = $('monBuilds'); if (bb) bb.innerHTML = bHtml;
    var ab = $('monAlarms'); if (ab) ab.innerHTML = aHtml;
    var rb = $('monRes'); if (rb) rb.innerHTML = rHtml;
    box.querySelectorAll('[data-del]').forEach(function (el) {
      el.onclick = function (ev) { ev.stopPropagation(); m2.builds.splice(Number(el.getAttribute('data-del')), 1); monSave(); renderMonitor(); };
    });
    box.querySelectorAll('[data-adm]').forEach(function (el) {
      el.onclick = function (ev) { ev.stopPropagation(); m2.alarms.splice(Number(el.getAttribute('data-adm')), 1); monSave(); renderMonitor(); };
    });
    // 到点提醒：只弹一次
    var hit = (m2.alarms || []).filter(function (a) { return !a.fired && a.end <= Date.now(); });
    if (hit.length) {
      hit.forEach(function (a) { a.fired = true; try { toast('提醒：' + a.name); } catch (e) {} });
      monSave();
    }
    var over = (m2.builds || []).filter(function (b) { return b.end <= Date.now(); });
    if (over.length) {
      m2.builds = m2.builds.filter(function (b) { return b.end > Date.now(); });
      monSave();
      try { toast(over[0].name + ' 已完成'); } catch (e) {}
    }
  }
  paint();
  if (S.view === 'monitor' && DETAIL) window.__monTimer = setInterval(paint, 1000);
}
/* =========================================================================
   pages2.js —— 对齐网页端补齐的精简页（2026-11-28）
   开荒检测 / 武勋排名 / 开荒上榜 / 胜率查询 / 阵容对位 / 战报统计 / 实报比对
   接口与网页端一一对应：
     /game/teamUser/kai            rank1 开荒检测
     /game/teamUser/data+groupWu   groupWu 分组武勋排名
     /game/24hLeaderboard*         develop 开荒上榜
     /api/platform/win-rate        playerWin / teamWin 胜率查询
     /game/lineups/summary         lineup 阵容对位
     /api/platform/analytics/*     战报统计（精简：武将/战法胜率 + 成员活跃）
     /game/battleReport/other/*    实报比对（两封战报逐项对照）
   ========================================================================= */

/* ---------------------------- 开荒检测 ----------------------------
 * 网页端 rank1：最近 4 份快照，最新为当前值，三档 cha = 当前战力 - 当时战力 */
S.kai = { rows: [], group: '', c1min: '', c1max: '', loading: false, err: '' };

function renderKai() {
  const k = S.kai;
  k.loading = true;
  $('view').innerHTML = '<div id="kaiBody">' + loadingBox('读取开荒数据…') + '</div>';
  gGet('/game/teamUser/kai', null, 60).then(d => {
    k.rows = (Array.isArray(d) ? d : []).slice();
    k.loading = false;
    kaiDraw();
  }).catch(e => {
    k.loading = false; k.err = e.message || String(e); k.rows = [];
    kaiDraw();
  });
}

function kaiDraw() {
  const k = S.kai;
  const groups = [...new Set(k.rows.map(r => r.group).filter(Boolean))].sort();
  const list = k.rows.filter(r =>
    (!k.group || r.group === k.group) &&
    (k.c1min === '' || num(r.cha1) >= num(k.c1min)) &&
    (k.c1max === '' || num(r.cha1) <= num(k.c1max))
  ).sort((a, b) => num(b.cha1) - num(a.cha1));

  const rowHtml = r => {
    const cls = num(r.cha1) <= 0 ? 'style="opacity:.55"' : '';
    return '<div class="trow" ' + cls + '><div class="l">' +
      '<span class="nm">' + esc(r.name || '-') + '</span>' +
      (r.group ? '<span class="tag">' + esc(r.group) + '</span>' : '') + '</div>' +
      '<div class="r"><span>今日增量 <b>' + num(r.cha1) + '</b></span>' +
      '<span class="sub2">' + num(r.cha2) + ' / ' + num(r.cha3) + '</span>' +
      '<span>战力 <b>' + fmtN(r.power) + '</b></span></div></div>' +
      '<div class="sub2" style="padding:0 0 5px 2px">入盟 ' + esc(r.joinTimeStr || '-') +
      ' · 三档对照 ' + esc(r.joinTimeStr1 || '-') + ' / ' + esc(r.joinTimeStr2 || '-') + ' / ' + esc(r.joinTimeStr3 || '-') + '</div>';
  };

  $('view').innerHTML =
    '<div class="card tight"><div class="row" style="gap:8px;flex-wrap:wrap">' +
    '<select id="kaiGroup" style="flex:1;min-width:100px;padding:8px;border-radius:9px">' +
    '<option value="">全部分组</option>' +
    groups.map(g => '<option value="' + esc(g) + '"' + (k.group === g ? ' selected' : '') + '>' + esc(g) + '</option>').join('') +
    '</select>' +
    '<input id="kaiMin" type="number" placeholder="今日增量≥" value="' + esc(k.c1min) + '" style="width:88px;padding:8px;border-radius:9px" />' +
    '<input id="kaiMax" type="number" placeholder="≤" value="' + esc(k.c1max) + '" style="width:70px;padding:8px;border-radius:9px" />' +
    '<button class="mini" id="kaiGo">刷新</button></div>' +
    '<div class="hint tiny" style="margin-top:6px">' + (k.err ? '服务端读取失败：' + esc(k.err) : '口径与网页端一致：最近 4 份成员快照，三档战力增量（cha1=最新一天）') + ' · 共 ' + k.rows.length + ' 人</div></div>' +
    (!list.length
      ? '<div class="empty">暂无匹配数据</div>'
      : '<div class="card tight">' + list.map(rowHtml).join('') + '</div>');

  const gp = $('kaiGroup'); if (gp) gp.onchange = () => { k.group = gp.value; kaiDraw(); };
  ['kaiMin', 'kaiMax'].forEach(id => {
    const el = $(id); if (el) el.addEventListener('blur', () => { k.c1min = $('kaiMin').value.trim(); k.c1max = $('kaiMax').value.trim(); kaiDraw(); });
  });
  const go = $('kaiGo'); if (go) go.onclick = renderKai;
}

/* ---------------------------- 分组武勋排名 ---------------------------- */
S.gwu = { dates: [], date: '', rows: [], loading: false, err: '' };

function renderGroupWu() {
  const g = S.gwu;
  $('view').innerHTML = '<div id="gwuBody">' + loadingBox('读取武勋快照…') + '</div>';
  gGet('/game/teamUser/data', null, 40).then(d => {
    // [{data:'YYYY-MM-DD', n:人数}]，按人数挑一份完整的当默认（与成员页同口径）
    g.dates = (Array.isArray(d) ? d : []).map(x => String((x && x.data != null) ? x.data : x)).filter(Boolean);
    if (!g.date && g.dates.length) g.date = g.dates[0];
    return gwuLoad();
  }).catch(e => { g.err = e.message || String(e); gwuDraw(); });
}

function gwuLoad() {
  const g = S.gwu;
  g.loading = true;
  return gGet('/game/teamUser/groupWu', { date: g.date }, 40).then(d => {
    g.rows = (Array.isArray(d) ? d : []).slice();
    g.loading = false;
    gwuDraw();
  }).catch(e => { g.loading = false; g.err = e.message || String(e); gwuDraw(); });
}

function gwuDraw() {
  const g = S.gwu;
  const total = g.rows.reduce((a, r) => a + num(r.totalWu), 0);
  $('view').innerHTML =
    '<div class="card tight"><div class="row" style="gap:8px">' +
    '<select id="gwuDate" style="flex:1;padding:8px;border-radius:9px">' +
    g.dates.map(d => '<option value="' + esc(d) + '"' + (g.date === d ? ' selected' : '') + '>' + esc(d) + '</option>').join('') +
    '</select><button class="mini" id="gwuGo">刷新</button></div>' +
    '<div class="stats" style="margin-top:8px">' +
    statCard('分组数', g.rows.length, '组') +
    statCard('总武勋', fmtN(total), '') +
    statCard('人均', fmtN(g.rows.reduce((a, r) => a + num(r.memberCount), 0) ? Math.round(total / g.rows.reduce((a, r) => a + num(r.memberCount), 0)) : 0), '') +
    '</div>' +
    (g.err ? '<div class="hint" style="margin-top:6px">服务端读取失败：' + esc(g.err) + '</div>' : '') + '</div>' +
    (!g.rows.length ? '<div class="empty">该日期没有武勋快照</div>' :
      '<div class="card tight">' + g.rows.map((r, i) =>
        '<div class="trow"><div class="l"><span class="sub2" style="min-width:16px">' + (i + 1) + '</span>' +
        '<span class="nm">' + esc(r.groupName || r.group || '-') + '</span></div>' +
        '<div class="r"><span>总 <b>' + fmtN(r.totalWu) + '</b></span>' +
        '<span>人均 <b>' + fmtN(r.aveTotalWu) + '</b></span>' +
        '<span>' + num(r.memberCount) + ' 人</span></div></div>').join('') + '</div>');

  const sel = $('gwuDate'); if (sel) sel.onchange = () => { g.date = sel.value; gwuLoad(); };
  const go = $('gwuGo'); if (go) go.onclick = gwuLoad;
}

/* ---------------------------- 开荒上榜名单 ----------------------------
 * 网页端 develop：24hLeaderboard 全榜 + photo / photo2 两个对比榜 */
S.dev = { all: [], p1: [], p2: [], tab: 'all', loading: false, err: '' };

function renderDevelop() {
  const d = S.dev;
  d.loading = true;
  $('view').innerHTML = '<div id="devBody">' + loadingBox('读取榜单…') + '</div>';
  Promise.all([
    gGet('/game/24hLeaderboard', null, 40).catch(() => []),
    gGet('/game/24hLeaderboard/photo', null, 40).catch(() => []),
    gGet('/game/24hLeaderboard/photo/2', null, 40).catch(() => [])
  ]).then(([all, p1, p2]) => {
    d.all = (Array.isArray(all) ? all : []).slice();
    d.p1 = (Array.isArray(p1) ? p1 : []).slice();
    d.p2 = (Array.isArray(p2) ? p2 : []).slice();
    d.loading = false;
    devDraw();
  }).catch(e => { d.loading = false; d.err = e.message || String(e); devDraw(); });
}

function devDraw() {
  const d = S.dev;
  const cur = d.tab === 'p1' ? d.p1 : d.tab === 'p2' ? d.p2 : d.all;
  $('view').innerHTML =
    '<div class="subtabs">' +
    '<button data-dt="all" class="' + (d.tab === 'all' ? 'active' : '') + '">总榜(' + d.all.length + ')</button>' +
    '<button data-dt="p1" class="' + (d.tab === 'p1' ? 'active' : '') + '">对比榜1(' + d.p1.length + ')</button>' +
    '<button data-dt="p2" class="' + (d.tab === 'p2' ? 'active' : '') + '">对比榜2(' + d.p2.length + ')</button>' +
    '</div>' +
    (!cur.length ? '<div class="empty">' + (d.err ? '服务端读取失败：' + esc(d.err) : '榜单还没有数据') + '</div>' :
      '<div class="card tight">' + cur.map((r, i) => {
        const top = num(cur[0] && (cur[0].power != null ? cur[0].power : cur[0].number)) || 1;
        const v = num(r.power != null ? r.power : r.number);
        return '<div class="trow"><div class="l"><span class="sub2" style="min-width:18px">' + (i + 1) + '</span>' +
          '<span class="nm">' + esc(r.name || '-') + '</span>' +
          (r.groupName ? '<span class="tag">' + esc(r.groupName) + '</span>' : '') + '</div>' +
          '<div class="r"><span><b>' + fmtN(v) + '</b></span>' +
          '<span class="bar" style="width:70px"><i style="width:' + Math.max(2, Math.round(v / top * 100)) + '%;background:var(--brand)"></i></span></div></div>';
      }).join('') + '</div>');

  document.querySelectorAll('[data-dt]').forEach(b => b.onclick = () => { d.tab = b.dataset.dt; devDraw(); });
}

/* ---------------------------- 胜率查询（玩家 / 队伍） ----------------------------
 * 网页端 playerWin / teamWin：/api/platform/win-rate */
S.wr = { tab: 'players', kw: '', minLv: '', minTroops: '', maxTroops: '', players: [], teams: [], used: 0, loading: false, err: '' };

/* 【2026-12-04 用户口径】胜率查询改成本机口径：
   ① 进页面就把本机全部战报算完直接显示，不需要点「查询」；
   ② 筛选条件只是在本机结果上再过一遍，改一个字就重算（不重绘输入框，不丢焦点）；
   ③ 队伍胜率按**武将名称**聚合与搜索，不再要求用户去搜「阵容字符串」。 */
var WR_NPC_RE = /守军|守城|精兵|城防军|驻守部队/;

function wrPassTroops(hp, minT, maxT) {
  if (!hp) return true;                      // 没兵力字段就不参与这项筛选
  if (minT && hp < minT) return false;
  if (maxT && hp > maxT) return false;
  return true;
}

function wrPassLevel(lv, minLv) {
  if (!minLv) return true;
  if (!lv) return true;                      // 没有武将明细的旧战报不因等级被剔掉
  return lv >= minLv;
}

function wrSideResult(b, side) {
  const r = num(b.result, -1);
  const win = WIN_RESULTS.indexOf(r) >= 0;
  const draw = [6, 7, 8, 13].indexOf(r) >= 0;
  if (draw) return 'draw';
  if (side === 'attack') return win ? 'win' : 'lose';
  return win ? 'lose' : 'win';
}

function wrHeroNames(hs) {
  return (hs || []).map(function (h) {
    return String((h && h.name) || '').replace(/\|/g, '·');
  }).filter(Boolean);
}

function wrMaxLevel(hs) {
  let lv = 0;
  (hs || []).forEach(function (h) { const v = num(h && h.level); if (v > lv) lv = v; });
  return lv;
}

function renderWinRate() {
  const w = S.wr;
  const isP = w.tab === 'players';
  const kwHint = isP ? '玩家名称（留空=全部）' : '武将名称（如 吕布，留空=全部）';
  $('view').innerHTML =
    '<div class="subtabs">' +
    '<button data-wt="players" class="' + (isP ? 'active' : '') + '">玩家胜率</button>' +
    '<button data-wt="teams" class="' + (isP ? '' : 'active') + '">队伍胜率</button>' +
    '</div>' +
    '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="wrKw" placeholder="' + kwHint + '" value="' + esc(w.kw) + '" style="flex:1 1 120px;padding:8px;border-radius:9px" />' +
    '<input id="wrMinLv" type="number" placeholder="最低等级" value="' + esc(w.minLv) + '" style="width:84px;padding:8px;border-radius:9px" />' +
    '<input id="wrMinT" type="number" placeholder="兵力下限" value="' + esc(w.minTroops) + '" style="width:84px;padding:8px;border-radius:9px" />' +
    '<input id="wrMaxT" type="number" placeholder="兵力上限" value="' + esc(w.maxTroops) + '" style="width:84px;padding:8px;border-radius:9px" />' +
    '<button class="mini" id="wrReset">重置</button></div>' +
    '<div class="hint tiny" style="margin-top:6px">' + (isP
      ? '样本：本机抓到的全部野对战报，攻守双方各算一份；进入页面即统计，条件只是在本机结果上筛选。'
      : '样本：本机战报里的双方阵容（按位置顺序），按武将名称聚合成队伍；搜索框输武将名即可。') +
    '</div></div>' +
    '<div id="wrBody"></div>';

  document.querySelectorAll('[data-wt]').forEach(function (b) {
    b.onclick = function () { w.tab = b.dataset.wt; renderWinRate(); };
  });
  ['wrKw', 'wrMinLv', 'wrMinT', 'wrMaxT'].forEach(function (id) {
    const el = $(id);
    if (!el) return;
    el.oninput = wrSync;
    el.onchange = wrSync;
    el.onkeydown = function (e) { if (e.key === 'Enter') wrSync(); };
  });
  const rs = $('wrReset');
  if (rs) rs.onclick = function () {
    w.kw = w.minLv = w.minTroops = w.maxTroops = '';
    renderWinRate();
  };
  wrCompute();
}

/* 只把输入读进状态，然后重算；不重绘输入框，避免打字时丢焦点 */
function wrSync() {
  const w = S.wr;
  if ($('wrKw')) w.kw = $('wrKw').value || '';
  if ($('wrMinLv')) w.minLv = $('wrMinLv').value || '';
  if ($('wrMinT')) w.minTroops = $('wrMinT').value || '';
  if ($('wrMaxT')) w.maxTroops = $('wrMaxT').value || '';
  wrCompute();
}

function wrCompute() {
  const w = S.wr;
  const kw = String(w.kw || '').trim();
  const minLv = num(w.minLv) || 0;
  const minT = num(w.minTroops) || 0;
  const maxT = num(w.maxTroops) || 0;
  const all = (typeof collectBattles === 'function') ? collectBattles(100000) : [];
  const members = (typeof collectMembers === 'function') ? (collectMembers() || []) : [];
  const groupOf = {};
  members.forEach(function (m) { groupOf[m.name] = m.group || m.groupName || ''; });

  const pm = new Map(), tm = new Map();
  let used = 0;

  const addPlayer = function (name, res, troops) {
    let p = pm.get(name);
    if (!p) { p = { player: name, group: groupOf[name] || '', battles: 0, win: 0, draw: 0, lose: 0, troops: 0 }; pm.set(name, p); }
    p.battles++;
    if (res === 'win') p.win++; else if (res === 'draw') p.draw++; else p.lose++;
    if (troops > 0) p.troops += troops;
  };
  const addTeam = function (names, res, troops, player) {
    const key = names.join('|');
    let t = tm.get(key);
    if (!t) { t = { team: names.join(' · '), names: names, battles: 0, win: 0, draw: 0, lose: 0, troops: 0, players: {} }; tm.set(key, t); }
    t.battles++;
    if (res === 'win') t.win++; else if (res === 'draw') t.draw++; else t.lose++;
    if (troops > 0) t.troops += troops;
    if (player) t.players[player] = 1;
  };

  all.forEach(function (b) {
    const an = String(b.attackName || '').trim();
    const dn = String(b.defendName || '').trim();
    if (!an || !dn) return;
    if (b.isAi) return;
    if (WR_NPC_RE.test(dn) || WR_NPC_RE.test(an)) return;   // 守军/城防这类 NPC 不算玩家胜率
    used++;
    const aRes = wrSideResult(b, 'attack'), dRes = wrSideResult(b, 'defend');
    const aHp = num(b.attackHp), dHp = num(b.defendHp);
    const aLv = wrMaxLevel(b.attackHeroInfo), dLv = wrMaxLevel(b.defendHeroInfo);
    const aNames = wrHeroNames(b.attackHeroInfo), dNames = wrHeroNames(b.defendHeroInfo);

    if (w.tab === 'players') {
      if ((!kw || an.indexOf(kw) >= 0) && wrPassTroops(aHp, minT, maxT) && wrPassLevel(aLv, minLv)) addPlayer(an, aRes, aHp);
      if ((!kw || dn.indexOf(kw) >= 0) && wrPassTroops(dHp, minT, maxT) && wrPassLevel(dLv, minLv)) addPlayer(dn, dRes, dHp);
    } else {
      if (aNames.length && (!kw || aNames.some(function (n) { return n.indexOf(kw) >= 0; })) &&
        wrPassTroops(aHp, minT, maxT) && wrPassLevel(aLv, minLv)) addTeam(aNames, aRes, aHp, an);
      if (dNames.length && (!kw || dNames.some(function (n) { return n.indexOf(kw) >= 0; })) &&
        wrPassTroops(dHp, minT, maxT) && wrPassLevel(dLv, minLv)) addTeam(dNames, dRes, dHp, dn);
    }
  });

  const rate = function (x) { return x.battles ? Math.round(x.win / x.battles * 1000) / 10 : 0; };

  if (w.tab === 'players') {
    const arr = Array.from(pm.values()).map(function (p) {
      p.winRate = rate(p);
      p.avgTroops = p.battles ? Math.round(p.troops / p.battles) : 0;
      return p;
    });
    arr.sort(function (a, b) { return b.battles - a.battles || b.winRate - a.winRate; });
    w.players = arr; w.teams = [];
  } else {
    const arr = Array.from(tm.values()).map(function (t) {
      return {
        team: t.team, names: t.names, battles: t.battles, win: t.win, draw: t.draw, lose: t.lose,
        winRate: rate(t), playerCount: Object.keys(t.players).length,
        players: Object.keys(t.players).slice(0, 6),
        avgTroops: t.battles ? Math.round(t.troops / t.battles) : 0
      };
    });
    arr.sort(function (a, b) { return b.battles - a.battles || b.winRate - a.winRate; });
    w.teams = arr; w.players = [];
  }
  w.used = used;
  wrDraw();
}

function wrRateCell(rate, battles) {
  if (!battles) return '<span class="sub2">—</span>';
  const c = rate >= 60 ? 'var(--winInk,#2e7d32)' : rate >= 40 ? '#b8860b' : '#c62828';
  return '<b style="color:' + c + '">' + num(rate) + '%</b>';
}

function wrDraw() {
  const w = S.wr;
  const box = $('wrBody'); if (!box) return;
  if (w.tab === 'players') {
    if (!w.players.length) {
      box.innerHTML = '<div class="empty">本机还没有可统计的野对战报' +
        (w.used ? '<br>当前筛选条件下没有匹配的玩家' : '<br>数据端开始抓取、打一场就会出现在这里') + '</div>';
      return;
    }
    const totalB = w.players.reduce(function (a, p) { return a + num(p.battles); }, 0);
    box.innerHTML = '<div class="hint">本机战报 ' + fmtN(w.used) + ' 条 · 匹配玩家 ' + w.players.length +
      ' 人 · 计入 ' + fmtN(totalB) + ' 场（攻守各算一份）</div>' +
      '<div class="card tight">' + w.players.map(function (p) {
        return '<div class="trow"><div class="l"><span class="nm">' + esc(p.player || '-') + '</span>' +
          (p.group ? '<span class="tag">' + esc(p.group) + '</span>' : '') +
          '<span class="sub2">' + num(p.battles) + ' 场 ' + num(p.win) + '胜 ' + num(p.draw) + '平 ' + num(p.lose) + '负</span></div>' +
          '<div class="r">' + wrRateCell(p.winRate, p.battles) +
          '<span class="sub2">均兵 ' + fmtN(p.avgTroops) + '</span></div></div>';
      }).join('') + '</div>';
  } else {
    if (!w.teams.length) {
      box.innerHTML = '<div class="empty">本机战报里还没有可用的阵容明细' +
        (w.used ? '<br>换个武将名试试，或清空搜索框看全部队伍' : '<br>战报需要带逐将阵容才会统计队伍') + '</div>';
      return;
    }
    box.innerHTML = '<div class="hint">本机战报 ' + fmtN(w.used) + ' 条 · 匹配队伍 ' + w.teams.length +
      ' 组（按武将名称聚合，位置顺序固定）</div>' +
      '<div class="card tight">' + w.teams.map(function (t) {
        return '<div class="trow"><div class="l"><span class="nm" style="font-size:12px">' + esc(t.team || '-') + '</span>' +
          '<span class="sub2">' + num(t.battles) + ' 场 · ' + num(t.playerCount) + ' 人用过' +
          (t.players && t.players.length ? ' · ' + esc(t.players.slice(0, 3).join('/')) : '') + '</span></div>' +
          '<div class="r">' + wrRateCell(t.winRate, t.battles) +
          '<span class="sub2">' + num(t.win) + '胜' + num(t.draw) + '平' + num(t.lose) + '负</span></div></div>';
      }).join('') + '</div>';
  }
}

/* ---------------------------- 阵容对位 ----------------------------
 * 网页端 lineup：/game/lineups/summary（敌方阵容 × 我方交手战绩） */
S.lu = { our: '', enemy: '', minSample: 1, minLv: '', rows: [], loading: false, err: '', loaded: false };

function renderLineup() {
  const l = S.lu;
  $('view').innerHTML =
    '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="luOur" placeholder="我方同盟（推荐指定）" value="' + esc(l.our) + '" style="flex:1 1 120px;padding:8px;border-radius:9px" />' +
    '<input id="luEnemy" placeholder="敌方同盟（可选）" value="' + esc(l.enemy) + '" style="flex:1 1 120px;padding:8px;border-radius:9px" />' +
    '<input id="luMin" type="number" placeholder="最少样本" value="' + esc(l.minSample) + '" style="width:80px;padding:8px;border-radius:9px" />' +
    '<button class="mini" id="luGo">查询</button></div>' +
    '<div class="hint tiny" style="margin-top:6px">样本：野外玩家对战（双方兵力≥10000）；夜间与攻城样本默认剔除，与网页端同口径</div></div>' +
    '<div id="luBody">' + loadingBox('读取对位数据…') + '</div>';
  $('luGo').onclick = () => {
    l.our = $('luOur').value.trim(); l.enemy = $('luEnemy').value.trim();
    l.minSample = num($('luMin').value) || 1;
    luLoad();
  };
  if (!l.loaded) luLoad(); else luDraw();
}

function luLoad() {
  const l = S.lu;
  l.loading = true;
  $('luBody').innerHTML = loadingBox('读取对位数据…');
  gGet('/game/lineups/summary', {
    ourAlliance: l.our, enemyAlliance: l.enemy,
    minSample: l.minSample, minLevel: l.minLv
  }, 90).then(d => {
    l.loading = false; l.loaded = true;
    l.rows = (d && d.lineups) || [];
    luDraw();
  }).catch(e => { l.loading = false; $('luBody').innerHTML = errBox('读取失败：' + (e.message || e)); });
}

function luDraw() {
  const l = S.lu;
  const box = $('luBody'); if (!box) return;
  if (!l.rows.length) { box.innerHTML = '<div class="empty">筛选条件下没有可用战报</div>'; return; }
  box.innerHTML = '<div class="hint">敌方阵容 ' + l.rows.length + ' 组 · 按交手次数排序</div>' +
    '<div class="card tight">' + l.rows.map(x =>
      '<div class="trow"><div class="l"><span class="nm" style="font-size:12px">' + esc(x.heroes || x.key || '-') + '</span>' +
      (x.unions && x.unions.length ? '<span class="tag">' + esc(x.unions.slice(0, 2).join('/')) + '</span>' : '') +
      '<span class="sub2">' + num(x.battles) + ' 场 · 我方阵容 ' + num(x.ourLineupCount) + ' 种 · 均兵 ' + fmtN(x.avgTroops) + '</span></div>' +
      '<div class="r">' + wrRateCell(x.winRate, x.battles) +
      '<span class="sub2">' + num(x.win) + '胜' + num(x.draw) + '平' + num(x.lose) + '负</span></div></div>').join('') + '</div>';
}

/* ---------------------------- 战报统计（精简） ----------------------------
 * 网页端 analyticsCenter 的核心两块：武将/战法胜率 + 成员活跃 */
S.ac = { tab: 'hero', kw: '', minB: 3, heroes: [], skills: [], loading: false, err: '' };

function renderAnalytics() {
  const a = S.ac;
  $('view').innerHTML =
    '<div class="subtabs">' +
    '<button data-at="hero" class="' + (a.tab === 'hero' ? 'active' : '') + '">武将胜率</button>' +
    '<button data-at="skill" class="' + (a.tab === 'skill' ? 'active' : '') + '">战法胜率</button>' +
    '<button data-at="act" class="' + (a.tab === 'act' ? 'active' : '') + '">成员活跃</button>' +
    '</div>' +
    (a.tab === 'act'
      ? '<div class="card tight"><div class="row" style="gap:6px">' +
        '<select id="acLook" style="flex:1;padding:8px;border-radius:9px">' +
        [[7, '近 7 天'], [14, '近 14 天'], [30, '近 30 天']].map(o =>
          '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select>' +
        '<button class="mini" id="acGo">刷新</button></div></div>' +
        '<div id="acBody">' + loadingBox('读取成员活跃…') + '</div>'
      : '<div class="card tight"><div class="row" style="gap:6px">' +
        '<input id="acKw" placeholder="武将 / 战法名称模糊搜索" value="' + esc(a.kw) + '" style="flex:1;padding:8px;border-radius:9px" />' +
        '<input id="acMin" type="number" placeholder="最少场次" value="' + esc(a.minB) + '" style="width:80px;padding:8px;border-radius:9px" />' +
        '<button class="mini" id="acGo">查询</button></div></div>' +
        '<div id="acBody">' + (a.heroes.length || a.skills.length ? '' : loadingBox('查询中…')) + '</div>');

  document.querySelectorAll('[data-at]').forEach(b => b.onclick = () => { a.tab = b.dataset.at; renderAnalytics(); });
  $('acGo').onclick = () => {
    if (a.tab === 'act') { acLoadActivity($('acLook').value); return; }
    a.kw = $('acKw').value.trim(); a.minB = num($('acMin').value) || 1;
    acLoad();
  };
  if (a.tab !== 'act') { if (!a.heroes.length && !a.err) acLoad(); else acDraw(); }
  else acLoadActivity(7);
}

function acLoad() {
  const a = S.ac;
  const box = $('acBody'); if (box && !a.heroes.length && !a.skills.length) box.innerHTML = loadingBox('查询中…');
  pGet('/analytics/hero-winrate', { keyword: a.kw, minBattles: a.minB, limit: 100 }, 60).then(d => {
    a.heroes = (d && d.heroes) || [];
    a.skills = (d && d.warSkills) || [];
    a.err = '';
    acDraw();
  }).catch(e => { a.err = e.message || String(e); acDraw(); });
}

function acDraw() {
  const a = S.ac;
  const box = $('acBody'); if (!box) return;
  if (a.err) { box.innerHTML = errBox('查询失败：' + a.err); return; }
  const rows = a.tab === 'hero' ? a.heroes : a.skills;
  if (!rows.length) { box.innerHTML = '<div class="empty">暂无符合条件的统计</div>'; return; }
  const maxB = num(rows[0] && rows[0].battles) || 1;
  box.innerHTML = '<div class="hint">' + rows.length + ' 条 · 按出场次数排序</div>' +
    '<div class="card tight">' + rows.map(r =>
      '<div class="trow"><div class="l"><span class="nm">' + esc(r.name || '-') + '</span>' +
      '<span class="bar" style="width:60px"><i style="width:' + Math.max(2, Math.round(num(r.battles) / maxB * 100)) + '%;background:var(--brand2)"></i></span>' +
      '<span class="sub2">' + num(r.battles) + ' 场</span></div>' +
      '<div class="r">' + wrRateCell(r.winRate, r.battles) +
      '<span class="sub2">' + num(r.win) + '胜' + num(r.draw) + '平' + num(r.lose) + '负</span></div></div>').join('') + '</div>';
}

function acLoadActivity(days) {
  const box = $('acBody');
  if (box) box.innerHTML = loadingBox('读取成员活跃…');
  pGet('/member-activity', { lookback: days }, 60).then(d => {
    const rows = (d && (d.members || d.rows || d.items)) || [];
    if (!box) return;
    if (!rows.length) { box.innerHTML = '<div class="empty">暂无活跃数据</div>'; return; }
    box.innerHTML = '<div class="card tight">' + rows.map(r =>
      '<div class="trow"><div class="l"><span class="nm">' + esc(r.name || r.player || '-') + '</span></div>' +
      '<div class="r"><span>战报 <b>' + num(r.battles != null ? r.battles : (r.count || 0)) + '</b></span>' +
      (r.lastTime ? '<span class="sub2">' + esc(String(r.lastTime).slice(5, 16)) + '</span>' : '') + '</div></div>').join('') + '</div>';
  }).catch(e => { if (box) box.innerHTML = errBox('读取失败：' + (e.message || e)); });
}

/* ---------------------------- 实报比对 ----------------------------
 * 网页端 compare：选两封战报，双方阵容逐项对照 */
S.bc = { a: null, b: null, loading: false };

function renderBattleCompare() {
  const s = S.bc;
  const card = (tag, r) => {
    if (!r) return '<div class="card tight"><div class="row"><b>' + tag + '</b><span style="flex:1"></span><button class="mini" data-bcpick="' + tag + '">选战报</button></div><div class="hint">还没选</div></div>';
    return '<div class="card tight"><div class="row"><b>' + tag + '</b>' +
      '<span class="sub2">#' + esc(r.id) + '</span><span style="flex:1"></span>' +
      '<button class="mini" data-bcpick="' + tag + '">换</button></div>' +
      '<div class="row" style="margin-top:4px"><span class="atk">' + esc(r.attackName || '攻方') + '</span><span class="arrow">→</span>' +
      '<span class="def">' + esc(r.defendName || '守方') + '</span><span class="badge">' + esc(r.resultStr || '') + '</span></div>' +
      '<div class="meta">' + esc(r.timeStr || '') + ' · ' + esc(r.widName || '') + '</div></div>';
  };
  let diff = '';
  if (s.a && s.b) {
    diff = bcDiffHtml(s.a, s.b);
  }
  $('view').innerHTML =
    '<div class="hint">选两封战报做逐项对照（兵力 / 阵容 / 结果），和网页端「实报比对」同源</div>' +
    card('A', s.a) + card('B', s.b) + diff;
  document.querySelectorAll('[data-bcpick]').forEach(btn => btn.onclick = () => bcPick(btn.dataset.bcpick));
}

function bcPick(which) {
  const mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 80;
  mask.innerHTML =
    '<div style="position:fixed;left:0;right:0;bottom:0;top:10vh;background:var(--surface);border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);display:flex;flex-direction:column;z-index:81">' +
    '<div style="padding:11px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px">' +
    '<b style="font-size:13.5px">选择战报 ' + esc(which) + '</b>' +
    '<input id="bcKw" placeholder="玩家 / 地点模糊搜索" style="flex:1;padding:7px;border-radius:9px" />' +
    '<button class="mini" id="bcGo">查询</button>' +
    '<button class="mini" data-x="1">关闭</button></div>' +
    '<div id="bcList" class="pklist" style="flex:1;max-height:none;border:none;border-radius:0">' + loadingBox('加载…') + '</div></div>';
  document.body.appendChild(mask);
  const close = () => { try { document.body.removeChild(mask); } catch (e) { } };
  mask.querySelector('[data-x]').onclick = close;
  const list = mask.querySelector('#bcList');
  const load = (kw) => {
    list.innerHTML = loadingBox('加载…');
    dataGet('/game/battleReport/other/new', { keyword: kw || '', page: 0, size: 40 }, 40).then(d => {
      const rows = (d && d.content) || [];
      if (!rows.length) { list.innerHTML = '<div class="empty">没有战报</div>'; return; }
      list.innerHTML = rows.map((r, i) =>
        '<div class="pk" data-i="' + i + '"><div style="flex:1;min-width:0">' +
        '<div style="font-size:12.5px"><span class="atk">' + esc(r.attackName || '攻方') + '</span> vs ' +
        '<span class="def">' + esc(r.defendName || '守方') + '</span><span class="badge">' + esc(r.resultStr || '') + '</span></div>' +
        '<div class="sub2">' + esc(r.timeStr || '') + ' · ' + esc(r.widName || '') + ' · #' + esc(r.id) + '</div></div></div>').join('');
      list.querySelectorAll('[data-i]').forEach(el => {
        el.onclick = () => {
          const r = rows[num(el.dataset.i)];
          close();
          dataGet('/game/battleReport/other/' + r.id, null, 40).then(full => {
            S.bc[which.toLowerCase()] = full || r;
            renderBattleCompare();
          }).catch(e => { toast('读取详情失败：' + e.message); S.bc[which.toLowerCase()] = r; renderBattleCompare(); });
        };
      });
    }).catch(e => { list.innerHTML = errBox(e.message); });
  };
  mask.querySelector('#bcGo').onclick = () => load(mask.querySelector('#bcKw').value.trim());
  load('');
}

function bcHeroLine(heroes) {
  return (heroes || []).map(h =>
    esc((h.name || '#').split('|')[0]) + ' Lv' + num(h.level) +
    (h.troopName ? '·' + esc(h.troopName) : '') + ' 兵' + fmtN(h.fullSoldier || h.curSoldier)
  ).join('<br>') || '<span class="sub2">（无明细）</span>';
}

function bcDiffHtml(a, b) {
  const rows = [
    ['结果', a.resultStr || '-', b.resultStr || '-'],
    ['时间', a.timeStr || '-', b.timeStr || '-'],
    ['地点', a.widName || '-', b.widName || '-'],
    ['攻方', a.attackName || '-', b.attackName || '-'],
    ['守方', a.defendName || '-', b.defendName || '-'],
    ['攻方兵力', fmtN(a.attackHp), fmtN(b.attackHp)],
    ['守方兵力', fmtN(a.defendHp), fmtN(b.defendHp)],
  ];
  let h = '<div class="subt">逐项对照</div><div class="card tight">';
  rows.forEach(r => {
    h += '<div class="kv"><span>' + r[0] + '</span><b>A: ' + r[1] + '　B: ' + r[2] + '</b></div>';
  });
  h += '</div>';
  h += '<div class="subt">攻方阵容</div><div class="card tight">' +
    '<div class="trow"><div class="l"><b>A</b><br>' + bcHeroLine(a.attackHeroInfo) + '</div>' +
    '<div class="l"><b>B</b><br>' + bcHeroLine(b.attackHeroInfo) + '</div></div></div>';
  h += '<div class="subt">守方阵容</div><div class="card tight">' +
    '<div class="trow"><div class="l"><b>A</b><br>' + bcHeroLine(a.defendHeroInfo) + '</div>' +
    '<div class="l"><b>B</b><br>' + bcHeroLine(b.defendHeroInfo) + '</div></div></div>';
  return h;
}
