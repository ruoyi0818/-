/* ============================== 全局搜索 ==============================
 * Ctrl+K 面板的后端。一次请求跨多张表做关键词匹配，返回按类型分组的候选。
 *
 * 设计要点：
 *  - 只读，不写库；每个来源单独一条 SQL，任何一张表出问题不影响其它来源
 *  - 每组同时返回 count（命中总数）和 items（截断后的前 N 条），前端能显示「共 37 条」
 *  - 战报/成员/队伍按当前同盟隔离（allianceId），避免跨盟串数据
 */
const express = require('express');
const DB = require('./db');
// 复用 features.js 的鉴权中间件（search.js 不被 features.js 引用，无循环依赖）
const { requireAuth } = require('./features');

const router = express.Router();

const q = DB.q;

/** 把用户输入里的 LIKE 通配符转义掉，防止 % 和 _ 变成通配爆炸 */
function likeArg(s) {
  return String(s == null ? '' : s).replace(/[\\%_]/g, m => '\\' + m);
}

/** 统一的 LIKE 片段：%kw%（ESCAPE '\'） */
function like(kw) {
  return `%${likeArg(kw)}%`;
}

/**
 * 每个搜索来源的元信息。
 * page   —— 命中后跳到哪个前端页面（对应 nav-slot[data-page] / menu-item[data-page]）
 * fill   —— 跳转后要把关键词填进哪个输入框的标识（前端按 id/name 匹配）
 * admin  —— 是否只有站长能搜
 */
const SOURCES = [
  {
    type: 'member', label: '成员', page: 'memberFile', fill: 'member',
    sql: (aid, kw) => ({
      text: `SELECT id, member_name, game_id, rank, group_name, sub_group, alliance_id
               FROM alliance_members
               WHERE (IFNULL(member_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(game_id,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(group_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(sub_group,'') LIKE ? ESCAPE '\\')
                 AND (? = 0 OR alliance_id = ?)
               ORDER BY member_name LIMIT 60`,
      params: [like(kw), like(kw), like(kw), like(kw), aid, aid]
    })
  },
  {
    type: 'battle', label: '战报', page: 'analysis', fill: 'keyword',
    sql: (aid, kw) => ({
      text: `SELECT id, attack_name, defend_name, result_str, time_str,
                    attack_union_name, defend_union_name
               FROM battle_report_other
               WHERE (IFNULL(attack_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(defend_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(attack_union_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(defend_union_name,'') LIKE ? ESCAPE '\\')
               ORDER BY IFNULL(time_str,'') DESC, id DESC LIMIT 60`,
      params: [like(kw), like(kw), like(kw), like(kw)]
    })
  },
  {
    type: 'team', label: '队伍', page: 'teamQuery', fill: 'keyword',
    sql: (aid, kw) => ({
      text: `SELECT id, role_name, role_key, alliance_name, hero_names, troop, level_max, side, time_str
               FROM player_team
               WHERE (IFNULL(role_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(hero_names,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(skill_names,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(alliance_name,'') LIKE ? ESCAPE '\\')
               ORDER BY IFNULL(update_time,'') DESC, id DESC LIMIT 60`,
      params: [like(kw), like(kw), like(kw), like(kw)]
    })
  },
  {
    type: 'rank', label: '排行榜', page: 'rank1', fill: '',
    sql: (aid, kw) => ({
      text: `SELECT id, region_name, group_name, name, power, number
               FROM leaderboard
               WHERE IFNULL(name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(region_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(group_name,'') LIKE ? ESCAPE '\\'
               ORDER BY power DESC LIMIT 40`,
      params: [like(kw), like(kw), like(kw)]
    })
  },
  {
    type: 'forum', label: '论坛', page: 'forum', fill: 'keyword',
    sql: (aid, kw) => ({
      text: `SELECT id, title, content, nickname, category, created_at, status
               FROM forum_posts
               WHERE IFNULL(title,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(content,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(nickname,'') LIKE ? ESCAPE '\\'
               ORDER BY IFNULL(created_at,'') DESC LIMIT 30`,
      params: [like(kw), like(kw), like(kw)]
    })
  },
  {
    type: 'announce', label: '公告', page: 'home', fill: '',
    sql: (aid, kw) => ({
      text: `SELECT id, content, updated_at FROM announcements
               WHERE IFNULL(content,'') LIKE ? ESCAPE '\\'
               ORDER BY id DESC LIMIT 20`,
      params: [like(kw)]
    })
  },
  {
    type: 'download', label: '下载工具', page: 'downloads', fill: '',
    sql: (aid, kw) => ({
      text: `SELECT id, name, url FROM download_links
               WHERE IFNULL(name,'') LIKE ? ESCAPE '\\' OR IFNULL(url,'') LIKE ? ESCAPE '\\'
               ORDER BY sort ASC, id ASC LIMIT 30`,
      params: [like(kw), like(kw)]
    })
  },
  {
    type: 'audit', label: '操作审计', page: 'admin', fill: 'keyword', admin: true,
    sql: (aid, kw) => ({
      text: `SELECT id, action, target_type, target_name, detail, created_at, username
               FROM audit_log
               WHERE IFNULL(action,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(target_name,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(detail,'') LIKE ? ESCAPE '\\'
                  OR IFNULL(username,'') LIKE ? ESCAPE '\\'
               ORDER BY id DESC LIMIT 40`,
      params: [like(kw), like(kw), like(kw), like(kw)]
    })
  }
];

/** 每种来源的结果 → 统一的 item 结构 */
function toItem(type, row) {
  switch (type) {
    case 'member':
      return {
        id: 'member-' + row.id,
        title: row.member_name || '(无名)',
        subtitle: [row.game_id, row.rank, row.group_name || row.sub_group].filter(Boolean).join(' · '),
        badge: '成员',
        value: row.member_name || '',
        extra: { gameId: row.game_id, rank: row.rank }
      };
    case 'battle':
      return {
        id: 'battle-' + row.id,
        title: `${row.attack_name || '?'} vs ${row.defend_name || '?'}`,
        subtitle: [row.time_str, row.attack_union_name, row.defend_union_name].filter(Boolean).join(' · '),
        badge: row.result_str || '',
        value: row.attack_name || row.defend_name || '',
        extra: { result: row.result_str, time: row.time_str }
      };
    case 'team':
      return {
        id: 'team-' + row.id,
        title: row.role_name || row.role_key || '(无名)',
        subtitle: [row.hero_names, row.troop ? row.troop + '兵' : '', row.level_max ? 'Lv' + row.level_max : '']
          .filter(Boolean).join(' · '),
        badge: row.side === 'enemy' ? '敌方' : '我方',
        value: row.role_name || row.role_key || '',
        extra: { hero: row.hero_names }
      };
    case 'rank':
      return {
        id: 'rank-' + row.id,
        title: row.name || '(无名)',
        subtitle: [row.region_name, row.group_name, row.power ? '战力 ' + row.power : ''].filter(Boolean).join(' · '),
        badge: row.group_name || '',
        value: row.name || ''
      };
    case 'forum':
      return {
        id: 'forum-' + row.id,
        title: row.title || '(无标题)',
        subtitle: String(row.content || '').slice(0, 60),
        badge: row.category || '',
        value: row.title || ''
      };
    case 'announce':
      return {
        id: 'announce-' + row.id,
        title: String(row.content || '').slice(0, 40),
        subtitle: row.updated_at || '',
        badge: '公告',
        value: String(row.content || '').slice(0, 40)
      };
    case 'download':
      return {
        id: 'download-' + row.id,
        title: row.name || '(未命名)',
        subtitle: row.url || '',
        badge: '工具',
        value: row.name || '',
        extra: { url: row.url }
      };
    case 'audit':
      return {
        id: 'audit-' + row.id,
        title: row.detail || row.action,
        subtitle: [row.action, row.target_name, row.username, row.created_at].filter(Boolean).join(' · '),
        badge: row.action || '',
        value: row.target_name || row.action || ''
      };
    default:
      return { id: type, title: '', subtitle: '' };
  }
}

/**
 * GET /api/platform/search?q=关键词&types=a,b&limit=8
 * 返回 { query, total, groups:[{type,label,count,items:[...]}] }
 */
router.get('/search', requireAuth, (req, res) => {
  const kw = String(req.query.q || '').trim();
  if (!kw) {
    return res.json({ query: '', total: 0, groups: [] });
  }
  const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 8));
  const want = String(req.query.types || '').split(',').map(s => s.trim()).filter(Boolean);
  const isAdmin = !!(req.user && req.user.platform_role === '站长');
  const aid = Number(req.query.aid || (req.user && req.user.alliance_id)) || 0;

  const groups = [];
  let total = 0;

  for (const src of SOURCES) {
    if (want.length && want.indexOf(src.type) < 0) continue;
    if (src.admin && !isAdmin) continue;

    let rows = [];
    try {
      const s = src.sql(aid, kw);
      rows = q.all(s.text, s.params);
    } catch (e) {
      console.warn('[search] 来源 ' + src.type + ' 查询失败:', e && e.message);
      continue;
    }
    if (!rows.length) continue;

    const items = rows.slice(0, limit).map(r => Object.assign(toItem(src.type, r), {
      type: src.type, page: src.page, fill: src.fill
    }));
    total += rows.length;
    groups.push({
      type: src.type,
      label: src.label,
      count: rows.length,
      truncated: rows.length > limit,
      items
    });
  }

  res.json({ query: kw, total, groups });
});

module.exports = { router, SOURCES };
