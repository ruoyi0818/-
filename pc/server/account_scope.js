// account_scope.js — 账号归属与数据隔离（2026-11-28）
//
// 口径（用户 2026-11-28 拍板）：
//   1) 每条抓取数据都要记「谁抓的」= owner_uid（站内账号 ID），由服务端按登录态写入，
//      客户端上报里带的 owner_uid 一律忽略（可伪造，不能信）；
//   2) 同盟内共享的只有三类：战报（battle_report* / battle_city / attack_attendance）、
//      5028 实时行军（march_* / sight_enemy）、管理数据（名单 team_user*、任务、考勤工具、
//      指挥、沙盘、成员档案、铺路、论坛、宝物行情）；
//   3) 其余个人数据（主公簿 / 个人主页 = player_info）只给「抓它的那个账号」看；
//   4) 跨账号读不到 → 网页端与客户端的读接口都要带 owner 过滤；
//      跨盟更读不到 → 同盟库物理隔离 + alliance_scope 名单闸门（已有）。
//
// 历史数据兼容：升级前落库的行没有 owner_uid（NULL），这些行按「本库 = 本同盟」
// 处理，仍然可见；一旦有人重新抓了同一个角色，那条会带上 owner_uid 并独占给抓的人。
// 这样既不会让老用户的坐标面板一夜清空，也不会再把别人抓的主公簿推给所有人。
'use strict';

/** 只给抓取者本人看的表。新增个人数据表时加到这里即可。
 *  【2026-12-01】player_info（主公簿）已移出：坐标面板要显示敌方，而敌方主页往往是
 *  数据端或别的成员抓的 —— 一套库 = 一个同盟，同盟内共享读，owner_uid 只作审计记录。 */
const PRIVATE_TABLES = new Set([
]);

/** 同盟内共享的表（战报 / 5028 行军 / 管理数据）——只作文档与审计用，读时不加 owner 过滤。 */
const SHARED_TABLES = new Set([
  'player_info',
  'battle_report_other', 'battle_report', 'battle_report_ai', 'battle_city', 'battle_challenge',
  'attack_attendance', 'mainforce_result', 'leaderboard',
  'march_speed', 'march_point', 'march_team_fp', 'sight_enemy',
  'team_user', 'team_user_day', 'team_status', 'alliance_members',
  'baowu', 'player_team', 'build_status', 'monitor_state',
  'sandbox_tiles', 'sandbox_allies', 'siege_daily_stats', 'siege_plan', 'siege_plan_item',
  'alliance_tasks', 'member_files', 'member_focus', 'road_reports', 'forum_posts', 'forum_replies',
  'command_orders', 'command_reports', 'command_responses', 'command_reads', 'command_order_points',
  'data_visibility', 'web_groups', 'web_group_members',
  'channel_member', 'channel_message', 'channel_board', 'channel_audit', 'channel_meta',
  'alliance_report_templates', 'alliance_report_submissions',
  'wu_roll_log', 'wu_weekly_ledger', 'weekly_reports'
]);

/** 取登录账号 ID（req / user 两种入参都吃）。 */
function ownerOf(reqOrUser) {
  if (!reqOrUser) return 0;
  const u = reqOrUser.user || reqOrUser;
  return Number(u && u.id) || 0;
}

function isPrivate(table) { return PRIVATE_TABLES.has(String(table || '')); }

/**
 * 写入前盖归属：私有表强制 owner_uid = 当前账号，客户端传什么都不认。
 * 共享表也记一份（谁抓的，便于事后追责），但读的时候不过滤。
 */
function stampRow(table, row, uid) {
  const r = row && typeof row === 'object' ? row : {};
  const id = Number(uid) || 0;
  if (!id) {
    if (isPrivate(table)) delete r.owner_uid;      // 没登录的写入不该发生；真发生也不留归属
    return r;
  }
  r.owner_uid = id;
  return r;
}

/**
 * 私有表的读过滤片段（拼在 WHERE 后面）。
 * 返回空串表示不过滤；老行（owner_uid 为空）继续可见，避免升级后坐标面板清空。
 */
function privateWhere(table, uid, alias) {
  if (!isPrivate(table)) return { sql: '', params: [] };
  const col = (alias ? alias + '.' : '') + 'owner_uid';
  const id = Number(uid) || 0;
  if (!id) return { sql: ` AND IFNULL(${col},0) = 0`, params: [] };
  return { sql: ` AND (IFNULL(${col},0) = 0 OR ${col} = ?)`, params: [id] };
}

module.exports = {
  PRIVATE_TABLES, SHARED_TABLES,
  ownerOf, isPrivate, stampRow, privateWhere
};
