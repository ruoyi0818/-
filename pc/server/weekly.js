/* ============================== 周报生成与推送 ==============================
 * 每周自动把本周战况汇总成一封周报，存库 + 可选邮件推送。
 *
 * 数据口径全部复用 db.js 的 ourSideOf / sideLossOf / outcomeOf，
 * 与「同盟交换比」「战线汇报」保持一致。
 *
 * 接口：
 *   GET  /alliances/:id/weekly-reports            历史周报列表
 *   GET  /alliances/:id/weekly-reports/:wk        某周详情
 *   POST /alliances/:id/weekly-reports/generate    手动生成（body: {weekKey}）
 *   POST /alliances/:id/weekly-reports/:rid/send   发邮件
 *   GET  /weekly-report-config                     读取自动推送配置
 *   PUT  /weekly-report-config                     保存自动推送配置
 */
const express = require('express');
const DB = require('./db');
const mailer = require('./mailer');
const bus = require('./bus');
const F = require('./features');

const router = express.Router();
const q = DB.q;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS weekly_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    week_key TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    title TEXT,
    payload TEXT,
    summary TEXT,
    mail_to TEXT,
    mail_sent INTEGER DEFAULT 0,
    mail_at TEXT,
    mail_error TEXT,
    created_at TEXT
  )`
];

function init() {
  for (const sql of TABLES) {
    try { q.run(sql); } catch (e) { /* ignore */ }
  }
}

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' '
    + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* ------------------------------ 周次工具 ------------------------------ */

/** ISO 周：周一为一周之首 */
function weekKeyOf(date) {
  const d = new Date(date || new Date());
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  // 挪到本周四 —— ISO 周以包含周四的那天为准
  const day = (t.getDay() + 6) % 7;      // 周一=0
  t.setDate(t.getDate() - day + 3);
  const firstThu = new Date(t.getFullYear(), 0, 4);
  const fDay = (firstThu.getDay() + 6) % 7;
  firstThu.setDate(firstThu.getDate() - fDay + 3);
  const week = 1 + Math.round((t - firstThu) / (7 * 24 * 3600 * 1000));
  return t.getFullYear() + '-W' + String(week).padStart(2, '0');
}

/** 某个 weekKey 对应的周一~周日 */
function weekRange(weekKey) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(weekKey || ''));
  if (!m) return null;
  const year = Number(m[1]), week = Number(m[2]);
  const jan4 = new Date(year, 0, 4);
  const jan4Day = (jan4.getDay() + 6) % 7;
  const monday = new Date(year, 0, 4 - jan4Day + (week - 1) * 7);
  const p = n => String(n).padStart(2, '0');
  const fmt = d => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  const sunday = new Date(monday.getTime() + 6 * 24 * 3600 * 1000);
  return { start: fmt(monday), end: fmt(sunday) };
}

/* ------------------------------ 设置读写 ------------------------------ */
function getSetting(key, dft) {
  const r = q.get('SELECT value FROM site_settings WHERE key = ?', key);
  if (!r || r.value == null || r.value === '') return dft;
  try { return JSON.parse(r.value); } catch (e) { return r.value; }
}
function setSetting(key, value) {
  q.run(`INSERT INTO site_settings (key,value,updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key, JSON.stringify(value == null ? null : value), now());
}
function mailConfig() {
  const c = getSetting('mailbox', null);
  if (!c || !c.host || !(c.fromEmail || c.user)) return null;
  return c;
}

/* ------------------------------ 生成周报 ------------------------------ */

/**
 * 汇总某同盟某周的战况。
 * 返回可直接渲染成周报的数据结构。
 */
function buildWeekly(allianceId, weekKey) {
  const aid = Number(allianceId);
  const wk = weekKey || weekKeyOf(new Date());
  const range = weekRange(wk);
  if (!range) return { error: '周次格式不正确，应形如 2026-W44' };

  const union = DB.allianceUnionName(aid) || '';
  const alliance = q.get('SELECT * FROM alliances WHERE id = ?', aid) || {};

  // ---- 战报明细（玩家交战 + 涉及我方的全部战报） ----
  const rows = q.all(
    `SELECT * FROM battle_report_other
      WHERE IFNULL(time_str,'') >= ? AND IFNULL(time_str,'') <= ?
      ORDER BY IFNULL(time_str,'') ASC`,
    range.start + ' 00:00:00', range.end + ' 23:59:59');

  const agg = { battles: 0, win: 0, lose: 0, draw: 0, ourLost: 0, enemyLost: 0 };
  const daily = new Map();
  const attackers = new Map();
  const defenders = new Map();
  let conquered = 0, lost = 0, pvpBattles = 0, pvpWin = 0, pvpLose = 0, pvpDraw = 0;
  let pvpOurLost = 0, pvpEnemyLost = 0;

  const dayKey = s => String(s || '').slice(0, 10);
  for (const r of rows) {
    const d = dayKey(r.time_str);
    if (!daily.has(d)) daily.set(d, { date: d, battles: 0, win: 0, lose: 0, draw: 0, conquered: 0, lost: 0 });
    const day = daily.get(d);

    if (!union) continue;
    const side = DB.ourSideOf(r, union);
    if (!side) continue;
    const outcome = DB.outcomeOf(Number(r.result), side);
    if (!outcome) continue;

    day.battles++;
    agg.battles++;
    if (outcome === 'win') { agg.win++; day.win++; }
    else if (outcome === 'lose') { agg.lose++; day.lose++; }
    else { agg.draw++; day.draw++; }

    const ourLost = DB.sideLossOf(r, side);
    const enemyLost = DB.sideLossOf(r, side === 'attack' ? 'defend' : 'attack');
    agg.ourLost += ourLost;
    agg.enemyLost += enemyLost;

    const me = side === 'attack' ? r.attack_name : r.defend_name;
    const foe = side === 'attack' ? r.defend_name : r.attack_name;
    if (side === 'attack') {
      attackers.set(me, (attackers.get(me) || 0) + 1);
      if (outcome === 'win') { conquered++; day.conquered++; }
    } else {
      defenders.set(me, (defenders.get(me) || 0) + 1);
      if (outcome === 'lose') { lost++; day.lost++; }
    }

    // 玩家交战（双方都是玩家，不含守军/城防）
    const isPvp = Number(r.is_ai) === 0 && Number(r.is_city) === 0
      && String(r.attack_union_name || '') !== '' && String(r.defend_union_name || '')
      && String(r.attack_union_name) !== String(r.defend_union_name);
    if (isPvp) {
      pvpBattles++;
      if (outcome === 'win') pvpWin++;
      else if (outcome === 'lose') pvpLose++;
      else pvpDraw++;
      pvpOurLost += ourLost;
      pvpEnemyLost += enemyLost;
    }
  }

  const ex = (n, d) => (d > 0 ? Math.round((n / d) * 100) / 100 : null);
  const winRate = agg.battles ? Math.round((agg.win / agg.battles) * 1000) / 10 : 0;

  // ---- 成员贡献 ----
  const members = q.all(
    `SELECT m.member_name AS name, m.rank AS rank, m.group_name AS grp,
            IFNULL(f.wu,0) AS wu, IFNULL(f.flipped,0) AS flipped, IFNULL(f.siege_count,0) AS siege
       FROM alliance_members m
       LEFT JOIN member_files f ON f.alliance_id = m.alliance_id AND f.member_name = m.member_name
      WHERE m.alliance_id = ?`, aid);

  // 本周该成员的交战次数
  const memberBattles = new Map();
  for (const r of rows) {
    if (!union) continue;
    const side = DB.ourSideOf(r, union);
    if (!side) continue;
    const me = side === 'attack' ? r.attack_name : r.defend_name;
    if (!me) continue;
    const e = memberBattles.get(me) || { battles: 0, win: 0, lose: 0 };
    const outcome = DB.outcomeOf(Number(r.result), side);
    e.battles++;
    if (outcome === 'win') e.win++;
    else if (outcome === 'lose') e.lose++;
    memberBattles.set(me, e);
  }

  const memberRows = members.map(m => {
    const b = memberBattles.get(m.name) || { battles: 0, win: 0, lose: 0 };
    return {
      name: m.name, rank: m.rank || '成员', group: m.grp || '',
      wu: Number(m.wu) || 0, flipped: Number(m.flipped) || 0, siege: Number(m.siege) || 0,
      battles: b.battles, win: b.win, lose: b.lose,
      rate: b.battles ? Math.round((b.win / b.battles) * 1000) / 10 : null,
      active: b.battles > 0
    };
  }).sort((a, b) => b.battles - a.battles || b.wu - a.wu || a.name.localeCompare(b.name, 'zh-CN'));

  // ---- 告警汇总 ----
  let alerts = [];
  try {
    const arows = q.all(
      `SELECT * FROM alert_log WHERE alliance_id = ? AND IFNULL(created_at,'') >= ? AND IFNULL(created_at,'') <= ?
        ORDER BY id DESC LIMIT 50`,
      aid, range.start + ' 00:00:00', range.end + ' 23:59:59');
    alerts = arows.map(a => ({
      metric: a.metric, level: a.level, message: a.message, createdAt: a.created_at
    }));
  } catch (e) { /* alert_log 可能还没建 */ }

  const dailyRows = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    allianceId: aid,
    allianceName: alliance.name || union || ('同盟 #' + aid),
    gameUnion: union,
    weekKey: wk,
    start: range.start,
    end: range.end,
    generatedAt: now(),
    summary: {
      battles: agg.battles, win: agg.win, lose: agg.lose, draw: agg.draw,
      winRate,
      troopExchange: ex(agg.enemyLost, agg.ourLost),
      winExchange: ex(agg.win, agg.lose),
      ourLostSum: agg.ourLost, enemyLostSum: agg.enemyLost,
      pvpBattles, pvpWin, pvpLose, pvpDraw,
      pvpTroopExchange: ex(pvpEnemyLost, pvpOurLost),
      pvpWinExchange: ex(pvpWin, pvpLose),
      conquered, lost,
      activeMembers: memberRows.filter(m => m.active).length,
      totalMembers: memberRows.length
    },
    daily: dailyRows,
    members: memberRows,
    topMembers: memberRows.slice(0, 10),
    idleMembers: memberRows.filter(m => !m.active),
    idleMembersShown: 30,
    topAttackers: [...attackers.entries()].map(([name, n]) => ({ name, n }))
      .sort((a, b) => b.n - a.n).slice(0, 10),
    topDefenders: [...defenders.entries()].map(([name, n]) => ({ name, n }))
      .sort((a, b) => b.n - a.n).slice(0, 10),
    alerts
  };
}

/** 纯文本摘要（存库 + 邮件正文都用它） */
function renderText(d) {
  const s = d.summary;
  const L = [];
  L.push(`【${d.allianceName}】周报 ${d.weekKey}（${d.start} ~ ${d.end}）`);
  L.push('');
  L.push(`■ 交战总览`);
  L.push(`  参战 ${s.battles} 场：胜 ${s.win} / 负 ${s.lose} / 平 ${s.draw}，胜率 ${s.winRate}%`);
  L.push(`  兵力交换比 ${s.troopExchange == null ? '—' : s.troopExchange}（敌损 ${s.enemyLostSum} / 我损 ${s.ourLostSum}）`);
  L.push(`  胜率交换比 ${s.winExchange == null ? '—' : s.winExchange}`);
  L.push(`  玩家交战 ${s.pvpBattles} 场：兵力交换比 ${s.pvpTroopExchange == null ? '—' : s.pvpTroopExchange}`);
  L.push(`  攻占土地 ${s.conquered} 块，丢失土地 ${s.lost} 块`);
  L.push(`  出勤 ${s.activeMembers}/${s.totalMembers} 人`);
  L.push('');
  if (d.daily.length) {
    L.push('■ 每日明细');
    for (const day of d.daily) {
      L.push(`  ${day.date}：交战 ${day.battles}（胜 ${day.win} / 负 ${day.lose}），攻占 ${day.conquered}，丢失 ${day.lost}`);
    }
    L.push('');
  }
  if (d.topMembers.length) {
    L.push('■ 成员战绩 TOP 10');
    for (const m of d.topMembers) {
      L.push(`  ${m.name}：交战 ${m.battles}（胜 ${m.win} / 负 ${m.lose}${m.rate == null ? '' : '，胜率 ' + m.rate + '%'}）`
        + `　武勋 ${m.wu}　翻地 ${m.flipped}`);
    }
    L.push('');
  }
  if (d.idleMembers.length) {
    const shown = d.idleMembers.slice(0, d.idleMembersShown || 30);
    L.push(`■ 本周无交战成员（${d.idleMembers.length} 人${d.idleMembers.length > shown.length ? '，仅列前 ' + shown.length + ' 人' : ''}）`);
    L.push('  ' + shown.map(m => m.name).join('、'));
    L.push('');
  }
  if (d.alerts.length) {
    L.push('■ 告警');
    for (const a of d.alerts.slice(0, 10)) L.push(`  [${a.level}] ${a.message}`);
    L.push('');
  }
  L.push(`生成时间 ${d.generatedAt}`);
  return L.join('\n');
}

/** HTML 邮件正文 */
function renderHtml(d) {
  const s = d.summary;
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const row = (k, v) => `<tr><td style="padding:5px 10px;color:#64748b;font-size:13px">${esc(k)}</td>`
    + `<td style="padding:5px 10px;color:#0f172a;font-size:13px;font-weight:600">${esc(v)}</td></tr>`;
  const trs = d.topMembers.map((m, i) => `<tr>`
    + `<td style="padding:5px 8px;font-size:12.5px">${i + 1}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${esc(m.name)}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${m.battles}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${m.win} / ${m.lose}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${m.rate == null ? '—' : m.rate + '%'}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${m.wu}</td>`
    + `<td style="padding:5px 8px;font-size:12.5px">${m.flipped}</td></tr>`).join('');
  return `<div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;color:#0f172a;max-width:640px">`
    + `<h2 style="margin:0 0 4px;font-size:19px">【${esc(d.allianceName)}】同盟周报</h2>`
    + `<p style="margin:0 0 16px;color:#64748b;font-size:13px">${esc(d.weekKey)}　${esc(d.start)} ~ ${esc(d.end)}</p>`
    + `<table style="border-collapse:collapse;margin-bottom:18px">`
    + row('参战场次', s.battles + ' 场（胜 ' + s.win + ' / 负 ' + s.lose + ' / 平 ' + s.draw + '）')
    + row('胜率', s.winRate + '%')
    + row('兵力交换比', s.troopExchange == null ? '—' : s.troopExchange)
    + row('胜率交换比', s.winExchange == null ? '—' : s.winExchange)
    + row('攻占 / 丢失土地', s.conquered + ' / ' + s.lost + ' 块')
    + row('参战成员', s.activeMembers + ' / ' + s.totalMembers + ' 人')
    + `</table>`
    + (trs ? `<h3 style="font-size:14px;margin:0 0 8px">成员战绩 TOP 10</h3>`
      + `<table style="border-collapse:collapse;width:100%;margin-bottom:18px">`
      + `<thead><tr style="background:#f1f5f9">`
      + ['#', '成员', '交战', '胜/负', '胜率', '武勋', '翻地'].map(h =>
        `<th style="padding:6px 8px;text-align:left;font-size:12px;color:#475569">${h}</th>`).join('')
      + `</tr></thead><tbody>${trs}</tbody></table>` : '')
    + `<p style="color:#94a3b8;font-size:11.5px;margin-top:20px">由联合指挥系统自动生成 · ${esc(d.generatedAt)}</p>`
    + `</div>`;
}

/** 生成并存库（同周重复生成会覆盖） */
function generateAndStore(allianceId, weekKey) {
  const d = buildWeekly(allianceId, weekKey);
  if (d.error) return d;
  const text = renderText(d);
  const existing = q.get('SELECT id FROM weekly_reports WHERE alliance_id = ? AND week_key = ?',
    d.allianceId, d.weekKey);
  const title = `${d.allianceName} 周报 ${d.weekKey}`;
  let id, replaced = false;
  if (existing) {
    q.run(`UPDATE weekly_reports SET start_date=?, end_date=?, title=?, payload=?, summary=? WHERE id=?`,
      d.start, d.end, title, JSON.stringify(d), text, existing.id);
    id = existing.id;
    replaced = true;
  } else {
    q.run(`INSERT INTO weekly_reports (alliance_id,week_key,start_date,end_date,title,payload,summary,created_at)
           VALUES (?,?,?,?,?,?,?,?)`,
      d.allianceId, d.weekKey, d.start, d.end, title, JSON.stringify(d), text, now());
    const row = q.get('SELECT MAX(id) AS i FROM weekly_reports');
    id = Number((row && row.i) || 0);
  }
  // 广播：网页端收到后提示「周报已生成 / 已更新」
  // 注意两条路径都要发 —— 「重新生成已有周报」同样是用户该知道的事，
  // 之前只在 INSERT 分支发，导致重复生成时前端完全没反应。
  try {
    bus.publish({
      type: 'weekly',
      allianceId: d.allianceId,
      allianceName: d.allianceName,
      weekKey: d.weekKey,
      reportId: id,
      replaced: replaced,
      title: title
    });
  } catch (e) { /* ignore */ }
  return { id: id, data: d, replaced: replaced };
}

/** 发邮件 */
async function sendReport(reportId, to) {
  const r = q.get('SELECT * FROM weekly_reports WHERE id = ?', Number(reportId));
  if (!r) return { error: '周报不存在' };
  const cfg = mailConfig();
  if (!cfg) return { error: '尚未配置发信邮箱（后台管理 → 站点设置）' };
  const dest = String(to || r.mail_to || '').trim();
  if (!dest) return { error: '请填写收件邮箱' };
  let data;
  try { data = JSON.parse(r.payload || '{}'); } catch (e) { data = {}; }
  try {
    await mailer.sendMail(cfg, {
      to: dest,
      subject: r.title || ('同盟周报 ' + r.week_key),
      html: renderHtml(data),
      text: r.summary || renderText(data)
    });
    q.run('UPDATE weekly_reports SET mail_to=?, mail_sent=1, mail_at=?, mail_error=NULL WHERE id=?',
      dest, now(), r.id);
    return { ok: true, to: dest };
  } catch (e) {
    q.run('UPDATE weekly_reports SET mail_to=?, mail_sent=0, mail_at=?, mail_error=? WHERE id=?',
      dest, now(), String(e && e.message || e), r.id);
    return { error: '发送失败：' + String(e && e.message || e) };
  }
}

/* ------------------------------ 路由 ------------------------------ */

router.get('/alliances/:id/weekly-reports', F.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!F.visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟周报' });
  const rows = q.all(
    `SELECT id, week_key, start_date, end_date, title, summary, mail_to, mail_sent, mail_at, mail_error, created_at
       FROM weekly_reports WHERE alliance_id = ? ORDER BY week_key DESC LIMIT 60`, id);
  res.json({
    reports: rows.map(r => ({
      id: r.id, weekKey: r.week_key, start: r.start_date, end: r.end_date,
      title: r.title, summary: r.summary,
      mailTo: r.mail_to, mailSent: !!r.mail_sent, mailAt: r.mail_at,
      mailError: r.mail_error, createdAt: r.created_at
    }))
  });
});

router.get('/alliances/:id/weekly-reports/:rid', F.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!F.visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟周报' });
  const r = q.get('SELECT * FROM weekly_reports WHERE id = ? AND alliance_id = ?',
    Number(req.params.rid), id);
  if (!r) return res.status(404).json({ error: '周报不存在' });
  let data = null;
  try { data = JSON.parse(r.payload || 'null'); } catch (e) { data = null; }
  res.json({
    id: r.id, weekKey: r.week_key, start: r.start_date, end: r.end_date,
    title: r.title, summary: r.summary, data,
    mailTo: r.mail_to, mailSent: !!r.mail_sent, mailAt: r.mail_at, mailError: r.mail_error
  });
});

router.post('/alliances/:id/weekly-reports/generate', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  const wk = String((req.body || {}).weekKey || '').trim();
  const r = generateAndStore(id, wk || undefined);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true, id: r.id, replaced: !!r.replaced, weekKey: r.data.weekKey });
});

router.post('/alliances/:id/weekly-reports/:rid/send', F.requireAuth, F.requireSiteAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const r = q.get('SELECT id FROM weekly_reports WHERE id = ? AND alliance_id = ?',
    Number(req.params.rid), id);
  if (!r) return res.status(404).json({ error: '周报不存在' });
  const out = await sendReport(r.id, (req.body || {}).to);
  if (out.error) return res.status(400).json({ error: out.error });
  res.json(out);
});

/* ---- 自动推送配置 ---- */
router.get('/weekly-report-config', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const c = getSetting('weeklyReport', null) || {};
  res.json({
    enabled: !!c.enabled,
    autoSend: !!c.autoSend,
    allianceId: Number(c.allianceId) || 0,
    to: c.to || '',
    dayOfWeek: Number(c.dayOfWeek) || 1,   // 1=周一
    hour: Number.isFinite(Number(c.hour)) ? Number(c.hour) : 9,
    mailConfigured: !!mailConfig()
  });
});

router.put('/weekly-report-config', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const b = req.body || {};
  setSetting('weeklyReport', {
    enabled: !!b.enabled,
    autoSend: !!b.autoSend,
    allianceId: Number(b.allianceId) || 0,
    to: String(b.to || '').trim(),
    dayOfWeek: Number(b.dayOfWeek) || 1,
    hour: Math.min(23, Math.max(0, Number(b.hour) || 0))
  });
  res.json({ ok: true });
});

module.exports = {
  router, init, buildWeekly, renderText, renderHtml,
  generateAndStore, sendReport, weekKeyOf, weekRange
};
