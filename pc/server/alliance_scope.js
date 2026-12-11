// alliance_scope.js — 已获取数据归属校验（防跨盟串库）
//
// 背景：一个账号可以绑定多个同盟库（含合并家族），数据端却只按「当前登录账号选的同盟」
// 往一个库里写。在同一台设备上切角色/切区服后继续数据获取，另一个盟的战报、成员名单会被
// 写进当前库，表现就是「A 盟里出现 B 盟的战报」。
//
// 这里在入库之前做一次归属判定：
//   · 身份类帧（主公簿 player / 同盟信息 cmd100）记录「这台设备当前抓到的是哪个盟 / 哪个区服」；
//   · 数据类帧（战报、成员名单、宝物、排行）拿它跟目标同盟（含合并家族）比对；
//   · 明确对不上就不入库，并把原因回给数据端（ack.rejected），前端能看到拦截计数。
//
// 只做「能判断才拦」：没有同盟名、没有区服、目标盟也没登记过区服时一律放行，
// 避免因为改过一次盟名就把正常数据全拦掉。开关在「同盟数据库管理器」里，随时可关。
const DB = require('./db');
const rosterSnap = require('./roster_snap');
const { q } = DB;

const TTL = 20000;
const cache = new Map();          // aid → { at, scope }

function norm(s) {
  return String(s == null ? '' : s)
    // 全角/半角、空白、常见分隔符、标点全部忽略：游戏盟名里「｜ 丨 · 」这类符号经常变
    .replace(/[\s\u3000]/g, '')
    .replace(/[|｜丨·・.。,，、;；:：\-—_~!！?？'"'"`()（）[\]【】<>《》]/g, '')
    .toLowerCase();
}

function rowOf(aid) {
  try {
    return q.get('SELECT id, name, game_union_name, union_id, data_root_id, data_strict FROM alliances WHERE id = ?', [aid]);
  } catch (e) {
    try { return q.get('SELECT id, name, data_root_id, data_strict FROM alliances WHERE id = ?', [aid]); }
    catch (e2) { return null; }
  }
}

function collect(aid) {
  const base = rowOf(aid);
  if (!base) return null;
  const root = Number(base.data_root_id) || aid;
  let fam = [base];
  try {
    const more = q.all('SELECT id, name, game_union_name, union_id, data_root_id, data_strict FROM alliances WHERE id = ? OR data_root_id = ?', [root, root]) || [];
    if (more.length) fam = more;
  } catch (e) { /* 老库缺列：只用自己 */ }

  const names = [];
  const push = (v) => { const t = norm(v); if (t && t.length >= 2 && !names.includes(t)) names.push(t); };
  const zones = [];
  const pushZone = (v) => { const t = norm(v); if (t && t.length >= 2 && !zones.includes(t)) zones.push(t); };
  let strict = false;
  // 是否掌握「游戏里的同盟名」：只有拿到了官方盟名才敢拦，否则仅凭站内自取的盟名
  // 判断会把正常数据全拦掉（站内名称可以随便改）。
  let authoritative = false;

  for (const a of fam) {
    push(a.name);
    if (a.game_union_name && String(a.game_union_name).trim()) { push(a.game_union_name); authoritative = true; }
    // NULL 视为开启（历史盟/新建盟没写过这一列）；只有显式 0 才是关。
    // 注意 Number(null) === 0，不能直接用 Number() 判断。
    if (a.data_strict == null || Number(a.data_strict) !== 0) strict = true;
  }
  for (const a of fam) {
    try {
      const binds = q.all('SELECT union_name, service_id, server_name FROM user_alliance_bindings WHERE alliance_id = ?', [Number(a.id)]) || [];
      for (const b of binds) {
        if (b.union_name && String(b.union_name).trim()) authoritative = true;
        push(b.union_name); pushZone(b.server_name); pushZone(b.service_id);
      }
    } catch (e) { /* ignore */ }
  }
  // 游戏侧认过的官方盟名（改名后 alliances.name 可能还是旧名，这里补齐）
  /* 【2026-12-02 审计 M6】union_id 每服独立编号、跨服撞号（X108 倾天上人间 =
   * X6172 漢建宁中兴 = S3597 怀八荒 都是 1007）。以前只按 union_id 查，
   * 会把别服的盟名塞进 scope.names —— 名字一旦混进来，matchesUnion 就会放宽归属闸门，
   * 别服数据反而能入库。现在必须按区服过滤：
   *   ① 本盟（含家族）已登记区服 → 只认同一区服的行；
   *   ② 一个区服都没登记 → 只认该 union_id 唯一一行（多行说明撞号，一律不采信）。 */
  try {
    const uids = fam.map(a => Number(a.union_id) || 0).filter(Boolean);
    if (uids.length) {
      const marks = uids.map(() => '?').join(',');
      const rows = q.all(
        `SELECT union_name, union_id, zone_key, service_id, server_name, updated_at
           FROM game_union_info WHERE union_id IN (${marks})
          ORDER BY updated_at DESC`, uids) || [];
      const zoneOk = (r) => {
        if (!zones.length) return false;                 // 判不了的走下面「唯一行」规则
        const z = norm(r.server_name) || norm(r.service_id) || norm(r.zone_key);
        if (!z) return false;
        return zones.some(s => z === s || z.includes(s) || s.includes(z));
      };
      let picked = rows.filter(zoneOk);
      if (!picked.length && !zones.length) {
        // 没登记区服：同一 union_id 只有一行才敢用（多行=撞号）
        const byUid = {};
        rows.forEach(r => { const k = String(r.union_id); (byUid[k] = byUid[k] || []).push(r); });
        picked = rows.filter(r => (byUid[String(r.union_id)] || []).length === 1);
      }
      picked.forEach(r => { if (r.union_name) { authoritative = true; push(r.union_name); } });
    }
  } catch (e) { /* ignore */ }

  return { aid, root, names, zones, strict, authoritative, family: fam.map(a => Number(a.id)) };
}

function scopeOf(aid) {
  const n = Number(aid) || 0;
  if (!n) return null;
  const hit = cache.get(n);
  const now = Date.now();
  if (hit && now - hit.at < TTL) return hit.scope;
  let scope = null;
  try { scope = collect(n); } catch (e) { scope = null; }
  cache.set(n, { at: now, scope });
  return scope;
}

function invalidate(aid) {
  if (aid) { cache.delete(Number(aid)); memberCache.delete(Number(aid)); }
  else { cache.clear(); memberCache.clear(); }
}

function matchesUnion(scope, name) {
  const t = norm(name);
  if (!t) return false;
  if (scope.names.includes(t)) return true;
  // 盟名里常带前缀/后缀（「汉｜秦风」vs「秦风」），双向包含也算同一盟
  for (const n of scope.names) {
    if (n.length >= 2 && (t.includes(n) || n.includes(t))) return true;
  }
  return false;
}

function matchesZone(scope, serviceId, serverName) {
  const z = norm(serverName) || norm(serviceId);
  // 🔴 2026-12-09 严格同区同名：目标盟登记了区服就必须比对；
  // 数据没带区服上下文时不能放行（否则切区抓的数据会串进本盟库）。
  if (!scope.zones.length) return true;      // 目标盟没登记区服 → 无从比对，放行（历史兜底）
  if (!z) return false;                      // 目标盟有区服但数据没带 → 拒收
  return scope.zones.some(s => s === z || s.includes(z) || z.includes(s));
}

const IDENTITY_TYPES = new Set(['player']);
// 内容里带「参战双方同盟」的帧
const BATTLE_TYPES = new Set(['battleReportOther', 'battle_report_other', 'battleReport',
  'battleReportAI', 'battle_report_ai', 'battleAI']);
// 这些帧带的是「谁的同盟」这个事实，一旦和当前库不符就是串库源头，先记录再决定拦不拦
const SCOPE_TYPES = new Set(['allianceInfo', 'unionInfo', 'player']);
const BLOCKABLE = new Set([
  'battleReportOther', 'battle_report_other', 'battleReport', 'battleReportAI', 'battle_report_ai', 'battleAI',
  'teamUser', 'baowu', 'attendance', 'leaderboard', 'allianceInfo', 'unionInfo', 'marchAction'
]);

function unionsIn(msg) {
  const one = msg.data || msg;
  const list = Array.isArray(one) ? one : [one];
  const out = [];
  for (const d of list) {
    if (!d || typeof d !== 'object') continue;
    for (const k of ['unionName', 'union_name', 'allianceName', 'alliance_name',
      'attackUnionName', 'attack_union_name', 'defendUnionName', 'defend_union_name',
      'attackAllianceName', 'defendAllianceName']) {
      const v = d[k];
      if (typeof v === 'string' && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

/**
 * 判定一条数据获取消息是否应该入库。
 * @returns {{reject:boolean, reason?:string, detail?:string, scope?:object}}
 */
function check(msg, ws) {
  const aid = Number((ws && ws.__allianceId) || 0) || Number((ws && ws.__userAid) || 0);
  if (!aid) return { reject: false };                       // 没登录/没同盟上下文：交给原逻辑（落主库）
  const scope = scopeOf(aid);
  if (!scope) return { reject: false };

  const type = String(msg && msg.type || '');
  // 先记录「这台设备现在抓的是哪个盟」
  if (SCOPE_TYPES.has(type) && ws) {
    const d = msg.data || msg || {};
    const un = d.unionName || d.union_name || d.allianceName || d.alliance_name;
    if (typeof un === 'string' && un.trim()) ws.__capUnion = un.trim();
    const svc = String(d.serviceId || d.service_id || '').trim();
    const srv = String(d.serverName || d.server_name || '').trim();
    if (svc || srv) ws.__capZone = { serviceId: svc, serverName: srv };
    if (ws.__capUnion) ws.__capUnionAt = Date.now();
  }

  if (!scope.strict || !scope.authoritative) return { reject: false, scope };
  if (!BLOCKABLE.has(type)) return { reject: false, scope };
  if (IDENTITY_TYPES.has(type)) return { reject: false, scope };

  // 只有「双方同盟名就是这条数据本身归属」的帧才按内容判定。
  // 排行榜 / 宝物 / 考勤这类帧里也会出现别人的同盟名（开荒榜全服都有），
  // 按内容判会把正常数据整批拦掉 —— 它们只认「这台设备刚抓的是哪个盟」。
  const byPayload = BATTLE_TYPES.has(type) || type === 'allianceInfo' || type === 'unionInfo';
  const names = byPayload ? unionsIn(msg) : [];
  if (names.length) {
    if (!names.some(n => matchesUnion(scope, n))) {
      return {
        reject: true, reason: 'alliance-mismatch', scope,
        detail: `数据里的同盟「${names.slice(0, 3).join(' / ')}」不属于当前数据库（${scope.names.length ? scope.names.join('、') : '未知'}）`
      };
    }
  } else if (ws && ws.__capUnion && !matchesUnion(scope, ws.__capUnion)) {
    // 帧里没有盟名，但设备刚刚在别处抓过主公簿 —— 以那一次为准
    return {
      reject: true, reason: 'alliance-mismatch', scope,
      detail: `当前数据获取角色属于「${ws.__capUnion}」，不在本数据库`
    };
  }

  if (ws && ws.__capZone) {
    if (!matchesZone(scope, ws.__capZone.serviceId, ws.__capZone.serverName)) {
      return {
        reject: true, reason: 'zone-mismatch', scope,
        detail: `当前数据获取区服「${ws.__capZone.serverName || ws.__capZone.serviceId}」与所选同盟区服不一致`
      };
    }
  }
  return { reject: false, scope };
}

/* ================== 细粒度判据（2026-12-03，供 data_gate 按类型组合） ==================
 * 为什么拆：check() 把三件事绑在一起 ——「记录这台设备现在抓的是哪个盟」「按帧内盟名判」
 * 「按设备上下文判」。所有数据类型只能一起用同一套，于是：
 *   · 地图/排行榜/城池这类**全服公共数据**被按盟名判，整批误拦（开荒榜里全是别人盟名）；
 *   · 名单/战报这类本盟数据又因为设备上下文串味（点开过别盟主公簿，之后整批被拒）。
 * 现在三种证据各成一个函数，由 data_gate 的**类型表**决定每种数据用哪个、用几个。
 */

/** ① 只记副作用：这一帧说明「这台设备在抓哪个盟/区服」。永不返回拒收。 */
function noteContext(msg, ws) {
  try {
    if (!ws || !SCOPE_TYPES.has(String((msg && msg.type) || ''))) return;
    const d = (msg && (msg.data || msg)) || {};
    const un = d.unionName || d.union_name || d.allianceName || d.alliance_name;
    if (typeof un === 'string' && un.trim()) ws.__capUnion = un.trim();
    const svc = String(d.serviceId || d.service_id || '').trim();
    const srv = String(d.serverName || d.server_name || '').trim();
    if (svc || srv) ws.__capZone = { serviceId: svc, serverName: srv };
    if (ws.__capUnion) ws.__capUnionAt = Date.now();
  } catch (e) { /* ignore */ }
}

/**
 * ② 帧内自带盟名（战报 / 同盟信息）。**只在这类帧上成立** ——
 * 排行榜、宝物、地图里出现的盟名是"别人的盟"，不能拿来判归属。
 */
function judgePayloadUnion(msg, aid) {
  const id = Number(aid) || 0;
  if (!id) return { reject: false, judged: false };
  const scope = scopeOf(id);
  if (!scope || !scope.strict || !scope.authoritative) return { reject: false, judged: false, scope };
  const names = unionsIn(msg);
  if (!names.length) return { reject: false, judged: false, scope };
  // 🔴 2026-12-09 严格同区同名：帧内带了区服就必须同时匹配区服，两个都过才算本盟
  const d = (msg && (msg.data || msg)) || {};
  const sid = String(d.serviceId || d.service_id || '').trim();
  const srv = String(d.serverName || d.server_name || '').trim();
  const hasZoneInFrame = !!(sid || srv);
  const nameOk = names.some(n => matchesUnion(scope, n));
  if (nameOk && (!hasZoneInFrame || matchesZone(scope, sid, srv))) {
    return { reject: false, judged: true, scope };
  }
  if (nameOk && hasZoneInFrame && !matchesZone(scope, sid, srv)) {
    return {
      reject: true, judged: true, reason: 'zone-mismatch', scope,
      detail: `数据区服「${srv || sid}」与同盟「${names[0]}」不匹配（严格同区同名）`
    };
  }
  return {
    reject: true, judged: true, reason: 'alliance-mismatch', scope,
    detail: `数据里的同盟「${names.slice(0, 3).join(' / ')}」不属于当前数据库`
      + `（${scope.names.length ? scope.names.join('、') : '未知'}）`
  };
}

/**
 * ③ 设备上下文：这台设备**最近一次**抓到的盟 / 区服。
 * 🔴 这是最容易被串味的一条证据 —— 设备只是点开过别盟某个人的主公簿，上下文就变成别盟。
 * 所以只有「这批数据一定是本盟的」类型（名单、战报、考勤、本盟资产）才允许用它判，
 * 全服数据（地图/榜单/行军）一律不判。
 */
function judgeCapturedContext(ws, aid) {
  const id = Number(aid) || 0;
  if (!id || !ws) return { reject: false, judged: false };
  const scope = scopeOf(id);
  if (!scope || !scope.strict || !scope.authoritative) return { reject: false, judged: false, scope };
  if (ws.__capUnion && !matchesUnion(scope, ws.__capUnion)) {
    return {
      reject: true, judged: true, reason: 'alliance-mismatch', scope,
      detail: `当前数据获取角色属于「${ws.__capUnion}」，不在本数据库`
    };
  }
  if (ws.__capZone && !matchesZone(scope, ws.__capZone.serviceId, ws.__capZone.serverName)) {
    return {
      reject: true, judged: true, reason: 'zone-mismatch', scope,
      detail: `当前数据获取区服「${ws.__capZone.serverName || ws.__capZone.serviceId}」与所选同盟区服不一致`
    };
  }
  return { reject: false, judged: true, scope };
}

/* ============================ 名单归属判定 ============================
 * 【2026-11-27】症状：A 盟的库里出现 B 盟整份成员名单，页面人数从 377 变 674。
 * 原因：成员名单帧（/ws teamUser、cmd 5026/103）本身**不带盟名**，入库只看
 *      「登录账号属于哪个同盟」。同一台数据端换角色/换账号继续抓，另一家的名单
 *      就整份写进了前一个盟的库（8 号盟混进 297 人外来名单，且与站内 377 人零重合）。
 * 做法：拿这批名字跟本盟已知成员（站内名单优先，没有才用最近一次快照）比重合度；
 *      两边都够大（>= 30）且**零重合**，就判定不属于本盟，拦下并指出最像哪个盟。
 *      本盟还没有基线（新盟首次抓取）时一律放行，不会误伤。
 */
const ROSTER_MIN = 30;
// 游戏里一个同盟最多 380 人（城池/等级再高也不会更多）。一次上报超过这个数，
// 必然是数据端把几个盟的名单混成一批传上来了 —— 这条规则不需要任何站内基线，
// 新盟第一次抓也能判（9 号盟那份 1009 人快照就是这么来的）。
const MAX_UNION_MEMBER = 380;
const rosterCache = new Map();          // aid → { at, set }

/**
 * 身份类帧（主公簿 / 个人主页）的归属判定。
 *
 * 【2026-11-28】check() 对 player 一律放行 —— 它要靠这帧记住「设备现在在哪个盟」。
 * 但「记一笔」和「写进某个账号的绑定凭据」是两件事：数据端在别家盟里点开任何人的
 * 主公簿，都会被记到「登录账号名下」，绑定弹窗随即显示一个陌生盟的角色。用户看到
 * 的就是「能读到别人抓的个人主页」。
 *
 * 口径：只在目标库确实掌握游戏官方盟名（authoritative）时才拦，避免站内自取盟名
 * 改名后误伤；判断不出就放行，交给上层的确认流程。
 */
function judgeIdentity(msg, ws) {
  const aid = Number((ws && ws.__allianceId) || 0);
  const d = (msg && (msg.data || msg)) || {};
  const name = String(d.unionName || d.union_name || d.allianceName || d.alliance_name || '').trim();
  if (!aid || !name) return { reject: false };
  const scope = scopeOf(aid);
  if (!scope || !scope.authoritative) return { reject: false, scope };
  if (matchesUnion(scope, name)) return { reject: false, scope };
  return {
    reject: true, reason: 'union-mismatch', scope,
    detail: `个人主页属于「${name}」，不属于当前数据库（${scope.names.join('、') || '未知'}）`
  };
}

function rosterNames(aid) {
  const n = Number(aid) || 0;
  if (!n) return new Set();
  const hit = rosterCache.get(n);
  if (hit && Date.now() - hit.at < TTL) return hit.set;
  const set = new Set();
  const put = (v) => { const t = norm(v); if (t) set.add(t); };
  // 优先用站内成员表：它是「审核 + 抓取导入」的稳定基线，不会被越界上传污染
  try {
    const rows = DB.allA(n, 'SELECT member_name AS n FROM alliance_members') || [];
    for (const r of rows) put(r.n);
  } catch (e) { /* 库不存在：忽略 */ }
  if (set.size < ROSTER_MIN) {
    try {
      // 【2026-12-03】只取人数合规的完整快照：混合快照（534 人，含别服成员）
      // 一旦成了闸门基线，后续正常名单反而会被判成「零重合」全拒。
      const snap = latestCleanSnap(n);
      const rows = snap
        ? (DB.allA(n, 'SELECT name AS n FROM team_user WHERE snap_date = ?', [snap]) || [])
        : [];
      for (const r of rows) put(r.n);
    } catch (e) { /* ignore */ }
  }
  rosterCache.set(n, { at: Date.now(), set });
  return set;
}

/** 这批名字最像哪个盟的（重合人数最多且不少于 20%）；没有就返回 null */
function rosterOwner(names, aid) {
  let best = null;
  let list = [];
  try { list = DB.q.all('SELECT id, name FROM alliances') || []; } catch (e) { list = []; }
  const need = Math.max(3, Math.floor(names.length * 0.2));
  for (const a of list) {
    const other = Number(a.id);
    if (!other || other === Number(aid)) continue;
    const set = rosterNames(other);
    if (set.size < ROSTER_MIN) continue;
    let hit = 0;
    for (const n of names) if (set.has(n)) hit++;
    if (hit >= need && (!best || hit > best.overlap)) best = { aid: other, name: a.name, overlap: hit };
  }
  return best;
}

/* ======================= 游戏同盟身份（union_id）======================= */
/* 【2026-11-27 根治】上面按名字重合判定是「事后猜」：新盟没有基线就判不了，
 * 混合批次里本盟占比够高时也会放过。真正的判据在数据端手里 —— 它知道自己
 * 抓的是哪个游戏同盟（cmd 100 的 union_id）。让数据端把 union_id 一起报上来，
 * 服务端直接拿它跟目标盟登记的 union_id 比，就不用猜了：
 *   · 一致 → 放行（这是最硬的证据，名单再混也不会错）；
 *   · 不一致 → 拒绝，并说清「这批是 #1010 霸王茶姬 的，本库是 #1007 天枢丨启明」；
 *   · 目标盟还没登记过 → 盟名对得上就顺手记下来，下次开始硬比对。
 * 老版本数据端不报 union_id 时，自动退回原来的名字重合判定，不会误伤。
 */

/** 这个盟（含合并家族）登记过的游戏同盟 union_id */
function familyUnionIds(aid) {
  const base = rowOf(aid);
  if (!base) return [];
  const root = Number(base.data_root_id) || Number(aid) || 0;
  let fam = [];
  try { fam = q.all('SELECT id, union_id FROM alliances WHERE id = ? OR data_root_id = ?', [Number(aid), root]) || []; }
  catch (e) { fam = []; }
  if (!fam.length) fam = [base];
  const ids = [];
  for (const a of fam) {
    const u = Number(a.union_id) || 0;
    if (u && !ids.includes(u)) ids.push(u);
  }
  return ids;
}

/**
 * 目标盟还没登记游戏同盟时，用数据端报上来的 union_id 补登记。
 * 只在「盟名对得上」时才写：否则会把别家的 union_id 绑到本盟，
 * 以后本盟自己抓的正常数据反而全被闸门拦住。
 */
function learnUnion(aid, claim) {
  const id = Number(aid) || 0;
  const uid = Number(claim && (claim.unionId || claim.union_id)) || 0;
  if (!id || !uid) return false;
  const claimName = String((claim && (claim.unionName || claim.union_name)) || '').trim();
  const sc = scopeOf(id);
  if (claimName && sc && !matchesUnion(sc, claimName)) return false;
  try {
    q.run("UPDATE alliances SET union_id = ?, game_union_name = COALESCE(NULLIF(?, ''), game_union_name) "
      + 'WHERE id = ? AND (union_id IS NULL OR union_id = 0)', [uid, claimName, id]);
    invalidate(id);
    return true;
  } catch (e) { return false; }
}

/**
 * 成员名单能不能写进这个盟。
 * @param {Array} list 待入库的成员行（name / roleName）
 * @param {number} aid 目标同盟
 * @param {object} [claim] 数据端声明的「这次抓的是哪个游戏同盟」：{unionId, unionName, totalMember}
 * @returns {{reject:boolean, judged?:boolean, reason?:string, detail?:string, overlap?:number, owner?:object}}
 */
function checkRoster(list, aid, claim) {
  const id = Number(aid) || 0;
  if (!Array.isArray(list) || !list.length) return { reject: false, judged: false };
  const names = [];
  for (const it of list) {
    const t = norm(it && (it.name || it.roleName));
    if (t) names.push(t);
  }
  if (!names.length) return { reject: false, judged: false };
  // 【2026-11-28 闸门硬化】绝对规则（单盟人数上限/分组数上限）不依赖目标盟，
  // 未绑盟账号（id=0）也必须判 —— 之前 `!id` 直接放行，cymolori-61044（远程拷贝版
  // 数据端顶着 ruoyi 登录态）整晚每 2 秒送 1495 人/264 组的混合名单帧全部 accept。
  const base = id ? (rowOf(id) || {}) : {};
  const label = base.name || (id ? ('#' + id) : '未绑盟账号');

  // ① 单盟上限：不需要基线，任何盟都能判。
  if (names.length > MAX_UNION_MEMBER) {
    return {
      reject: true, judged: true, reason: 'roster-oversize', overlap: null,
      detail: `这批成员名单有 ${names.length} 人，超过游戏单盟上限 ${MAX_UNION_MEMBER} 人，`
        + `不可能属于同一个同盟，已整批拒绝（请确认数据端只抓「${label}」自己的成员页）`
    };
  }

  // ①b 分组数上限（2026-11-28 加，2026-12-03 修正两次）
  //   实测合法值：X0108 是 14~25 组、13238 是 23 组、S3597 是 7~28 组、accept 流里最高 35 组；
  //   真正的多盟混合名单是 88~97 组。原来定 40 太贴着真实值 —— 45 组的 222 人名单被整批拒，
  //   用户看到的就是「同盟名单获取不到」。现在把阈值放到 60（只拦明显的混合），
  //   并且**用硬证据压过弱信号**：这批人里有相当比例已经是本盟成员，就说明是本盟名单
  //   （游戏改分组/合并分组都会让组数变多，那不是混盟）。
  const MAX_UNION_GROUPS = 60;
  const groupSet = new Set();
  for (const it of list) {
    const g = norm(it && (it.groupName || it.group || it.group_name));
    if (g) groupSet.add(g);
  }
  if (groupSet.size > MAX_UNION_GROUPS) {
    let knownInBatch = 0;
    try {
      const ownNow = id ? rosterNames(id) : null;
      if (ownNow && ownNow.size) for (const n of names) if (ownNow.has(n)) knownInBatch++;
    } catch (e) { /* 拿不到既有名单：按原判据拒 */ }
    // 重合门槛：至少 30 人，且不低于这批的 20%（防止 5 人小批次靠 1 个重名混进来）
    const needHit = Math.min(30, Math.max(5, Math.floor(names.length * 0.2)));
    if (knownInBatch < needHit) {
      return {
        reject: true, judged: true, reason: 'roster-groups-oversize', overlap: knownInBatch,
        detail: `这批名单带 ${groupSet.size} 个分组（正常同盟 7~35 个，多盟混合通常 88 个以上），`
          + `且只有 ${knownInBatch} 人是本库已知成员 —— 判定为混合名单，已整批拒绝`
      };
    }
  }

  // 未绑盟账号：绝对规则已判完，但没有目标盟可比对（unionId/基线都无从谈起）。
  // 🔴【2026-12-03 修正】以前这里返回 `reject:false`（accept），上层对未绑盟账号
  // 又不写 team_user —— 结果是**数据被静默吞掉**：客户端看到 ack 成功、日志全绿，
  // 用户在成员页一条都看不到，只会反馈「名单获取不到」。
  // 现在明确拒收并给出可读原因，数据端会把它当 rejected 处理并提示用户去绑盟。
  // 注意这不影响数据端继续抓：绑好盟之后下一批就会正常入库。
  if (!id) {
    return {
      reject: true, judged: true, unbound: true, reason: 'roster-unbound', overlap: 0,
      detail: `${names.length} 人名单已收到，但**这个账号还没有绑定同盟**，无法确定写入哪个盟库 —— `
        + `请先在网页端「同盟 → 绑定同盟」里选择自己的盟，再重新抓一次成员页。`
    };
  }

  // ② 数据端声明了抓的是哪个游戏同盟 → 直接比 union_id（最硬的证据）。
  const cuid = Number(claim && (claim.unionId || claim.union_id)) || 0;
  // ②a 区服硬校验：union_id 会跨服撞号（X108 与 X6172 都是 #1007），
  //     光比 union_id 拦不住「换号抓另一个服」。数据端从 cmd100 拿到了区服，
  //     这里拿它和本盟绑定的区服比 —— 对不上就是别的服。
  const scatter = (function () {
    const sid = String((claim && (claim.serviceId || claim.service_id)) || '').trim();
    const sname = String((claim && (claim.serverName || claim.server_name)) || '').trim();
    if (!sid && !sname) return null;
    let sc = null;
    try { sc = scopeOf(id); } catch (e) { sc = null; }
    if (!sc || !sc.zones || !sc.zones.length) return null;   // 没登记区服：不拦
    if (matchesZone(sc, sid, sname)) return null;
    // 区服名字的写法各端不统一（x0108 / X108 / 108区 / 13238 / s17238），
    // 先按「纯数字编号」再比一次：x0108→108、X108→108、108区→108 就能对上。
    // 只有数字也对不上才算「真的不是同一个服」——避免因为写法差异把正常名单全拒。
    const zd = (v) => String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');
    const ck = [zd(sid), zd(sname)].filter(Boolean);
    const zk = (sc.zones || []).map(zd).filter(Boolean);
    if (!ck.length || !zk.length) return null;               // 判不出来：不拦
    if (ck.some(x => zk.some(y => x === y))) return null;
    return { sid: sid || sname, zones: sc.zones };
  })();
  if (scatter) {
    return {
      reject: true, judged: true, reason: 'roster-zone', unionId: cuid || null, overlap: 0,
      detail: `这批名单采集自「${scatter.sid}」，而本库「${label}」登记的是`
        + `「${scatter.zones.join(' / ')}」—— 抓的是别的区服，已整批拒绝`
    };
  }
  if (cuid) {
    const claimName = String((claim.unionName || claim.union_name) || '').trim();
    const ids = familyUnionIds(id);
    if (!ids.length) {
      // 本盟还没登记过游戏同盟：盟名对得上就顺手记下来，从下一批开始硬比对。
      // 不拦 —— 新盟首次抓取不该被自己的闸门挡住。
      const learned = learnUnion(id, claim);
      return { reject: false, judged: true, byUnion: true, unionId: cuid, learned };
    }
    if (ids.includes(cuid)) {
      // 🔴【2026-12-03 事故】union_id 会**跨服撞号**：X108 的「倾丨天上人间」和
      // X6172 的「漢丨建宁中兴」都是 #1007，两台设备各抓一个服，名单却按 union_id
      // 判成同一家，534 人塞进一份快照（自家 186 + 别服 348，零重合）。
      // 角色ID 每服各自递增，混进来必然和本服玩家撞号 → 敌我判定把敌人判成我方，
      // 「隐藏我方」把敌方一起隐藏。所以 union_id 对得上也要再验一道：
      // 这批名字与本盟既有名单**零重合**且人数不少 → 是另一个服的名单，整批拒收。
      const own = rosterNames(id);
      if (own.size >= 100 && names.length >= 50) {
        let hit = 0;
        for (const n of names) if (own.has(n)) hit++;
        if (hit === 0) {
          return {
            reject: true, judged: true, reason: 'roster-foreign', unionId: cuid, overlap: 0,
            detail: `这批 ${names.length} 人虽然声明是同盟 #${cuid}，但与本库「${label}」`
              + `的 ${own.size} 名成员零重合 —— #${cuid} 在不同区服各有一个同盟，`
              + `这多半是**另一个区服**的名单（角色ID 跨服会撞号），已整批拒绝`
          };
        }
      }
      return { reject: false, judged: true, byUnion: true, unionId: cuid };
    }
    return {
      reject: true, judged: true, reason: 'union-mismatch', unionId: cuid, overlap: 0,
      detail: `这批名单来自游戏同盟 #${cuid}${claimName ? '「' + claimName + '」' : ''}，`
        + `本库是「${label}」（游戏同盟 #${ids.join(' / #')}），已拒绝入库`
    };
  }

  // ③ 老版本数据端没有声明归属：退回按名字重合度判（下面这段是原逻辑）。
  if (names.length < ROSTER_MIN) return { reject: false, judged: false };
  const own = rosterNames(id);
  if (own.size < ROSTER_MIN) return { reject: false, judged: false };
  let hit = 0;
  for (const n of names) if (own.has(n)) hit++;
  if (hit > 0) {
    // 【2026-11-27】混合批次：数据端本地把两家的名单揉成一份再上传时，
    // 整批里既有本盟的人也有别家的人，只看「有没有重合」会放过去。
    // 正常整团抓取重合率很高（实测 371 人里对上 357，96%）；
    // 一旦一大批名单里本盟只占三成以下，基本就是把别家名单混进来了。
    const ratio = hit / names.length;
    if (names.length >= 100 && ratio < 0.35) {
      return {
        reject: true, judged: true, reason: 'roster-mixed', overlap: hit,
        detail: `这批 ${names.length} 人里只有 ${hit} 人属于「${label}」`
          + `（${Math.round(ratio * 100)}%），其余像是别的同盟的名单，已整批拒绝`
      };
    }
    return { reject: false, judged: true, overlap: hit };
  }
  const owner = rosterOwner(names, id);
  return {
    reject: true, judged: true, reason: 'roster-mismatch', overlap: 0, owner,
    detail: owner
      ? `这批 ${names.length} 人名单与「${label}」零重合，其中 ${owner.overlap} 人属于「${owner.name}」——像是抓了别的同盟`
      : `这批 ${names.length} 人名单与「${label}」已知成员零重合，抓的可能是没在本站登记的同盟`
  };
}

/* ======================= 战报归属判定 =======================
 * 【2026-11-28】用户红线：所有数据都要加归属验证。战报跟名单同根的风险 ——
 * 数据端换角色/换账号继续抓，另一家的战斗会以「登录账号的盟」名义入库，
 * 概览/战况把别盟战报当成自己的算。判定顺序：
 *   ① 无盟账号（个人抓）→ 放行，owner_uid 归个人库，无盟可错；
 *   ② 数据端声明了 unionId（新版）→ 与目标盟（含合并家族）硬比对，同 checkRoster；
 *   ③ 老版本无声明 → 战报内容交叉验证：玩家自己参与的战斗，攻/守必有一方
 *      带本盟盟名。行内只要出现非空盟名且**没有一个**匹配本盟 → 整批拒收；
 *      全是空盟名（打野/AI）或部分匹配 → 放行（宁松勿错杀真实战斗）。
 */
function judgeBattle(msg, ws) {
  const aid = Number((ws && ws.__allianceId) || (ws && ws.__userId ? 0 : 0)) || 0;
  if (!aid) return { reject: false, judged: false };   // 无盟个人抓，无盟可错
  const claim = msg || {};
  const cuid = Number(claim.unionId || claim.union_id) || 0;

  // ① 声明了抓的是哪个游戏同盟 → 直接比 union_id（最硬的证据）
  if (cuid) {
    const ids = familyUnionIds(aid);
    const claimName = String(claim.unionName || claim.union_name || '').trim();
    if (!ids.length) {
      // 本盟还没登记过游戏同盟：盟名对得上就顺手记下来，从下一批开始硬比对
      const learned = learnUnion(aid, claim);
      return { reject: false, judged: true, byUnion: true, learned };
    }
    if (ids.includes(cuid)) return { reject: false, judged: true, byUnion: true };
    const base = rowOf(aid) || {};
    return {
      reject: true, judged: true, reason: 'battle-union-mismatch',
      detail: `这批战报来自游戏同盟 #${cuid}${claimName ? '「' + claimName + '」' : ''}，`
        + `本库是「${base.name || '#' + aid}」（游戏同盟 #${ids.join(' / #')}），已拒绝入库`
    };
  }

  // ② 老版本没声明 → 只能对带盟名的野战/攻城战报做内容交叉验证
  const items = Array.isArray(claim.data) ? claim.data : (claim.data ? [claim.data] : []);
  if (!items.length) return { reject: false, judged: false };
  const unions = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    for (const k of ['attackUnionName', 'attack_union_name', 'defendUnionName', 'defend_union_name']) {
      const t = norm(it[k]);
      if (t && !unions.includes(t)) unions.push(t);
    }
  }
  if (!unions.length) return { reject: false, judged: false };   // 全空（打 AI/野地）：内容判不了
  const sc = scopeOf(aid);
  if (!sc || !sc.authoritative) return { reject: false, judged: false };
  if (unions.some((u) => matchesUnion(sc, u))) {
    return { reject: false, judged: true, overlap: 1 };
  }
  const base = rowOf(aid) || {};
  return {
    reject: true, judged: true, reason: 'battle-union-mismatch', overlap: 0,
    detail: `这批 ${items.length} 场战报的双方同盟（${unions.slice(0, 3).join('、')}`
      + `${unions.length > 3 ? ' 等' : ''}）没有一个属于「${base.name || '#' + aid}」，`
      + `像是抓了别的同盟的战斗，已整批拒绝`
  };
}

/* ======================= 通用归属声明判定 =======================
 * 【2026-11-28 全端审计】名单/战报/主公簿之外，其余帧（地图格子/郡势力/城池/
 * 要塞/目击/宝物/考勤/排行榜/监视器/出兵指令等）此前没有任何归属判定 ——
 * 数据端换角色抓别盟，这些帧会以「登录账号的盟」名义写进本盟库。
 * 统一兜底：只要消息顶层声明了 unionId（数据端从 cmd 100 学到的
 * 「这次抓的是哪个游戏同盟」），就与目标盟（含合并家族）硬比对，对不上整帧拒收；
 * 本盟还没登记过 union_id 时沿用 learnUnion 的安全规则（盟名对得上才补登记）。
 * 没声明的不拦（老版本数据端没有这个字段），交给既有闸门与内容判定。
 * player / teamUser / battleReport* 已有专用闸门，不走这里，避免重复判定。 */
function judgeClaim(claim, aid) {
  const id = Number(aid) || 0;
  const cuid = Number(claim && (claim.unionId || claim.union_id)) || 0;
  if (!id || !cuid) return { reject: false, judged: false };
  const ids = familyUnionIds(id);
  const claimName = String((claim && (claim.unionName || claim.union_name)) || '').trim();
  if (!ids.length) {
    const learned = learnUnion(id, { unionId: cuid, unionName: claimName });
    return { reject: false, judged: true, byUnion: true, learned };
  }
  if (ids.includes(cuid)) return { reject: false, judged: true, byUnion: true };
  const base = rowOf(id) || {};
  return {
    reject: true, judged: true, reason: 'union-mismatch',
    detail: `这批数据来自游戏同盟 #${cuid}${claimName ? '「' + claimName + '」' : ''}，`
      + `本库是「${base.name || '#' + id}」（游戏同盟 #${ids.join(' / #')}），已拒绝入库`
  };
}

// 全量失效：名单缓存和 scope 缓存都要清（以前只清 rosterCache，
// 改完盟名/合并关系后 20 秒内还按旧 scope 判定，测试里会看到「authoritative 不该是 true」）
function invalidateAll() { rosterCache.clear(); cache.clear(); memberCache.clear(); }

/* ======================= 同盟成员索引（2026-12-03） =======================
 * 用户口径：「别猜了，直接核对同盟人员名单，ID 一样就不显示（我方）」。
 *
 * 以前判敌我只认两条证据：队伍主的 union_id 是否 ∈ 本盟登记、盟名是否吻合。
 * 这两条都依赖游戏下发的拓展字段 —— union_id 在增量帧里经常缺、盟名带「丨｜·」
 * 这类装饰符，于是「开了隐藏我方还是显示队友」反复出现。
 *
 * 现在加第三条最硬的证据：本盟成员名单里的**游戏角色 ID**。
 *   ① team_user（成员名单快照）的 role_id 就是游戏角色ID，5028 行军行的 roleId
 *      也是同一个编号；
 *   ② alliance_members（站内审核名单）的 game_id 形如「#8729900」，取数字部分。
 * 命中即我方，完全不依赖 union_id / 盟名。名字也一并收进来做兜底（改名/换号）。
 *
 * 缓存 60 秒（一次点地要判十几支队伍，不能每次都扫 367 行）；名单入库时
 * invalidate() 会一起清掉。 */
const memberCache = new Map();
const MEMBER_TTL = 60 * 1000;

function digitsOf(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

/**
 * 该盟「可用」的最新快照：从新到旧挑第一份人数不超过单盟上限的。
 *
 * 🔴【2026-12-03 事故】不能直接用 MAX(snap_date)：12-03 11:40 那份快照被写进了
 * 348 个**别的区服**的成员（union_id 都是 1007，跨服撞号，闸门按 union_id 判就放进来了），
 * 总共 534 人 —— 超过游戏单盟上限 380。角色ID 是**每个服各自递增**的 5 位数字，
 * 跨服混进来就必然和本服毫不相干的玩家撞号；memberIndex 一旦吃进这份名单，
 * 敌我判定会把大半敌人判成「我方」，悬浮窗「隐藏我方」就把敌方一起隐藏了。
 * 所以这里只认「人数说得通」的快照：全都不合规时宁可返回空（退回 union_id/盟名判），
 * 也绝不用一份明显超员的名单去隐藏队伍。
 */
function latestCleanSnap(a) {
  try {
    const rows = DB.allA(a, `SELECT snap_date AS d, COUNT(*) AS n FROM team_user
      WHERE IFNULL(snap_date, '') <> ''
      GROUP BY snap_date ORDER BY snap_date DESC LIMIT 16`) || [];
    return rosterSnap.pickSnapDate(rows);
  } catch (e) { return ''; }
}

/** 本盟（含合并家族）成员索引：{ ids:Set<角色ID>, names:Set<归一化名字>, size } */
function memberIndex(aid) {
  const n = Number(aid) || 0;
  const empty = { ids: new Set(), names: new Set(), size: 0 };
  if (!n) return empty;
  const hit = memberCache.get(n);
  const now = Date.now();
  if (hit && now - hit.at < MEMBER_TTL) return hit;

  const ids = new Set();
  const names = new Set();
  let fam = [n];
  try {
    const base = rowOf(n);
    const root = Number(base && base.data_root_id) || n;
    const rows = q.all('SELECT id FROM alliances WHERE id = ? OR data_root_id = ?', [root, root]) || [];
    fam = rows.map(r => Number(r.id)).filter(Boolean);
    if (fam.indexOf(n) < 0) fam.unshift(n);
  } catch (e) { fam = [n]; }

  for (const a of fam) {
    // 【2026-12-03 第二轮】不再只看「最新一份人数合规的快照」——实测 368 人的
    // 快照里也可能有 129 个敌盟成员（跨盟混抓，人数照样 <380）。改成跨快照投票：
    // 真成员在多数完整快照里都出现，混进来的只出现一两次。见 roster_snap.pickTrustedSnap。
    try {
      const metas = DB.allA(a, `SELECT snap_date AS d, COUNT(*) AS n FROM team_user
        WHERE IFNULL(snap_date, '') <> ''
        GROUP BY snap_date ORDER BY snap_date DESC LIMIT 16`) || [];
      const trusted = rosterSnap.pickTrustedSnap(metas, (d) =>
        DB.allA(a, 'SELECT name, role_id FROM team_user WHERE snap_date = ?', [d]) || []);
      for (const rid of trusted.ids) ids.add(rid);
      for (const nm of trusted.names) names.add(nm);
    } catch (e) { /* 该盟还没有成员名单表 */ }
    try {
      const rows = DB.allA(a, 'SELECT member_name, game_id FROM alliance_members') || [];
      for (const r of rows) {
        const rid = digitsOf(r.game_id);
        if (rid) ids.add(rid);
        const nm = norm(r.member_name);
        if (nm && nm.length >= 2) names.add(nm);
      }
    } catch (e) { /* 忽略 */ }
  }

  const out = { at: now, ids, names, size: ids.size + names.size };
  if (memberCache.size > 32) memberCache.clear();
  memberCache.set(n, out);
  return out;
}

module.exports = {
  check, checkRoster, judgeIdentity, judgeBattle, judgeClaim, scopeOf, invalidate, invalidateAll, matchesUnion, norm,
  noteContext, judgePayloadUnion, judgeCapturedContext,
  MAX_UNION_MEMBER, familyUnionIds, memberIndex,
};
