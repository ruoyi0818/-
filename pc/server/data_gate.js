/**
 * data_gate.js —— 按数据类型分开的抓取闸门（2026-12-03）
 *
 * 【为什么必须拆】
 * 以前所有抓取数据共用一个判定链：`gate`（通用盟名/区服）→ `rg`（名单）→
 * `idv`（身份）→ `btv`（战报）→ `cv`（claim 兜底），压成一个 `bad` 短路。三个毛病：
 *   1) 弱判据杀真数据：`teamUser` 除了过名单判据，还要过通用 `check()`，而 `check()`
 *      用的是 `ws.__capUnion`（这台设备**上一次**抓到的盟名）—— 设备点开过别盟某人
 *      主公簿，之后推上来的整批本盟名单被判 `alliance-mismatch` 整批拒。
 *   2) 全服数据和本盟数据共用一套判据：地图/排行榜/城池里出现的都是**别人的盟名**，
 *      按盟名判等于整批误拦；反过来名单/考勤又因为设备上下文串味被误杀。
 *   3) 共用一个 reason，日志只知道「被拒」，不知道被哪一层拒的。
 *
 * 【现在的结构】
 *   ① 每种 `msg.type` 在 POLICY 表里**显式声明归属证据**（EV），一眼能看清这类数据
 *      「凭什么算本盟的」；
 *   ② 执行器只负责按证据调用对应判据，不再有任何隐式兜底；
 *   ③ 没登记的类型走 DEFAULT（= 老行为：claim + 上下文），并打一次告警，逼着补登记。
 *
 * 【证据分级】
 *   NONE     全服公共数据（地图/榜单/行军/视野）：**不判归属** —— 它们本来就不属于某个盟
 *   CLAIM    数据端在消息顶层声明的 unionId（cmd 100），最硬，但只对"我抓的就是这个盟"成立
 *   CONTEXT  这台设备最近抓到的盟/区服 —— 最容易串味，只给"一定是本盟"的类型用
 *   PAYLOAD  帧内自带盟名（战报攻守双方 / 同盟信息），只在这些帧上成立
 *   ROSTER   成员名单：人数上限 / 分组 / 跨服 / 与既有成员重合
 *   IDENTITY 主公簿身份
 *   BATTLE   战报归属（unionId 或攻守盟名交叉验证）
 */

const allianceScope = require('./alliance_scope');

/** 归属证据 */
const EV = {
  NONE: 'none',
  CLAIM: 'claim',
  CONTEXT: 'context',
  PAYLOAD: 'payload',
  ROSTER: 'roster',
  IDENTITY: 'identity',
  BATTLE: 'battle',
};

/**
 * 类型表 —— 每种抓取数据一行，写明它靠什么证据判归属。
 *
 * `ctx: true` 表示除了主证据，再叠加一道「设备上下文」校验（只给一定是本盟的类型用）。
 * 别嫌这张表长：这张表就是「每种数据能不能过」的唯一说明，出了争议直接看这里。
 */
const POLICY = {
  /* ---------- 成员名单：专用判据（人数/分组/跨服/重合） ---------- */
  teamUser: { ev: EV.ROSTER },

  /* ---------- 身份：主公簿/个人主页 ---------- */
  player: { ev: EV.IDENTITY },

  /* ---------- 战报三类别名：攻守双方必有一方带本盟名 ---------- */
  battleReport: { ev: EV.BATTLE },
  battleReportAI: { ev: EV.BATTLE },
  battle_report_ai: { ev: EV.BATTLE },
  battleAI: { ev: EV.BATTLE },
  battleReportOther: { ev: EV.BATTLE },
  battle_report_other: { ev: EV.BATTLE },

  /* ---------- 全是本盟的东西：claim + 设备上下文 ---------- */
  attendance: { ev: EV.CLAIM, ctx: true },        // 考勤
  battleChallenge: { ev: EV.CLAIM, ctx: true },   // 战报挑战
  challenge: { ev: EV.CLAIM, ctx: true },
  teamStatus: { ev: EV.CLAIM, ctx: true },        // 队伍状态
  buildStatus: { ev: EV.CLAIM, ctx: true },       // 建造
  baowu: { ev: EV.CLAIM, ctx: true },             // 宝物（自家库存）
  pcap_action: { ev: EV.CLAIM, ctx: true },       // 出兵指令
  marchAction: { ev: EV.CLAIM, ctx: true },

  /* ---------- 同盟信息本身：帧里的盟名就是它正在看的盟 ---------- */
  allianceInfo: { ev: EV.PAYLOAD },
  unionInfo: { ev: EV.PAYLOAD },

  /* ---------- 全服公共数据：不判归属 ----------
   * 地图格子、势力分布、城池、要塞、排行榜：全服一份，任何盟看到的都一样。 */
  mapCell: { ev: EV.NONE },
  regionForce: { ev: EV.NONE },
  cityInfo: { ev: EV.NONE },
  fort: { ev: EV.NONE },
  leaderboard: { ev: EV.NONE },
  /* 行军/视野：内容是全服的（敌方也会行军、也会被看到），所以**不叠设备上下文**
   * ——否则点开过别盟主公簿就把敌军行军全丢了；但仍看数据端声明的 unionId：
   * 换号去抓别盟时声明对不上，整批不写进本盟的 march_team_fp。 */
  marchTeam: { ev: EV.CLAIM },
  enemySighting: { ev: EV.CLAIM },

  /* ---------- 控制帧：不进业务判定 ---------- */
  hello: { ev: EV.NONE, control: true },
  heartbeat: { ev: EV.NONE, control: true },
  frameProbe: { ev: EV.NONE, control: true },
  pcap_stats: { ev: EV.NONE, control: true },
};

/** 没登记的类型沿用老行为（claim + 上下文），并告警一次逼着补登记。 */
const DEFAULT_POLICY = { ev: EV.CLAIM, ctx: true };
const warned = new Set();

function asList(v) {
  if (Array.isArray(v)) return v;
  return v == null ? [] : [v];
}

function claimOf(msg) {
  const m = msg || {};
  return {
    unionId: m.unionId != null ? m.unionId : m.union_id,
    unionName: m.unionName || m.union_name || '',
    totalMember: m.totalMember || m.total_member || 0,
    serviceId: m.serviceId || m.service_id || '',
    serverName: m.serverName || m.server_name || '',
  };
}

function runSafe(fn, id) {
  try {
    return fn() || null;
  } catch (e) {
    // 判据自己炸了不能当成「拒收」——那会把正常数据全堵死。放行 + 记日志。
    try { console.log(`[gate] 判据 ${id} 异常（已放行）：${(e && e.message) || e}`); } catch (_) {}
    return null;
  }
}

/** 主证据 → 判据函数 */
const JUDGES = {
  [EV.ROSTER]: c => allianceScope.checkRoster(c.list, c.aid, c.claim),
  [EV.IDENTITY]: c => allianceScope.judgeIdentity(c.msg, c.ws),
  [EV.BATTLE]: c => allianceScope.judgeBattle(c.msg, c.ws),
  [EV.CLAIM]: c => allianceScope.judgeClaim(c.claim, c.aid),
  [EV.PAYLOAD]: c => allianceScope.judgePayloadUnion(c.msg, c.aid),
  [EV.CONTEXT]: c => allianceScope.judgeCapturedContext(c.ws, c.aid),
};

/**
 * 判定一帧抓取数据。
 * @param {object} ctx { type, msg, ws, aid?, claim?, list? }
 * @returns {{reject:boolean, reason:string, detail:string, judge:string, ev:string, extra:object}}
 */
function check(ctx) {
  const c = Object.assign({}, ctx || {});
  // aid 只有一个来源：连接上的 __allianceId。调用方显式传了就认它，绝不两处各算一套。
  if (c.aid == null) c.aid = Number((c.ws && c.ws.__allianceId) || 0);
  c.aid = Number(c.aid) || 0;
  const type = String(c.type || '');
  c.claim = c.claim || claimOf(c.msg);
  if (!c.list) c.list = asList(c.msg && c.msg.data);

  let pol = POLICY[type];
  if (!pol) {
    pol = DEFAULT_POLICY;
    if (!warned.has(type) && type) {
      warned.add(type);
      try { console.log(`[gate] 未登记类型「${type}」→ 按默认策略（claim+上下文）放行判定，请补进 data_gate.POLICY`); } catch (_) {}
    }
  }

  const fail = (r, judge) => ({
    reject: true,
    reason: r.reason || judge,
    detail: r.detail || '',
    judge,
    ev: pol.ev,
    extra: r,
  });
  const pass = (extra) => ({ reject: false, reason: '', detail: '', judge: pol.ev, ev: pol.ev, extra: extra || null });

  // ① 主证据
  if (pol.ev !== EV.NONE) {
    const fn = JUDGES[pol.ev];
    if (fn) {
      const r = runSafe(() => fn(c), pol.ev);
      if (r && r.reject) return fail(r, pol.ev);
      // ② 叠加设备上下文（只给「一定是本盟」的类型）
      if (pol.ctx) {
        const r2 = runSafe(() => allianceScope.judgeCapturedContext(c.ws, c.aid), pol.ev + '+ctx');
        if (r2 && r2.reject) return fail(r2, pol.ev + '+ctx');
      }
      // ③ 通过之后才记「这台设备现在抓的是哪个盟」——被拒的别盟信息不该污染上下文，
      //    否则一条别盟主公簿会让后面几十帧全被判成跨盟。
      if (!pol.control) allianceScope.noteContext(c.msg, c.ws);
      return pass(r);
    }
  }

  // NONE / 未实现的主证据：不判归属，但控制帧以外仍记上下文（供后面的本盟数据用）
  if (!pol.control) allianceScope.noteContext(c.msg, c.ws);
  return pass(null);
}

/** 该类型是否显式登记过（供上层做灰度/自检）。 */
function hasPolicy(type) {
  return !!POLICY[String(type || '')];
}

/** 列出所有声明（自检/文档用）。 */
function listPolicies() {
  return Object.keys(POLICY).map(t => ({ type: t, ev: POLICY[t].ev, ctx: !!POLICY[t].ctx }));
}

module.exports = { check, hasPolicy, listPolicies, claimOf, POLICY, DEFAULT_POLICY, EV };
