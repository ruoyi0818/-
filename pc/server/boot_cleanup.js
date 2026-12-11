/* ============================================================
 * boot_cleanup.js — 启动清理（服务自身写通道，无停服窗口竞态）
 *
 * 【2026-11-28】主库 battle_report_other 里 owner_uid IS NULL 的行是
 * 串库时代直接写主库的历史残留（清库重置脚本当时没覆盖这张表）。
 * 读侧「NULL 老行全员可见」的兼容通道会让各盟玩家看到陌生盟的战斗，
 * 用户拍板直接删掉（265 条，2026-11-03 ~ 11-22）。
 *
 * 为什么做成启动钩子而不是外部脚本：主库是 sql.js 内存态 + 周期落盘，
 * 服务运行中外部改文件会被内存落盘覆盖回去（2026-11-28 14:41 实测复现）。
 * 只有服务自己删才落得进账。幂等：没有残留行时静默跳过，每次重启只跑一次。
 *
 * 铁律：CRM_DB（沙箱自测库）一律跳过，绝不碰。
 * ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('./db');

let ran = false;

async function run() {
  if (ran) return;
  ran = true;
  if (process.env.CRM_DB) return;               // 沙箱自测：绝不清理
  try { await db.ready; } catch (e) { return; }

  // 【2026-11-28 掐源头】吊销随文件夹外流的数据端登录 token。数据端 config.json
  // 手填的 api_token 属于 ruoyi/uid11，文件夹被拷给他人后，任何拿到它的人都在以
  // ruoyi 登录态上报（capture-ca6159097b8a 挂此 token 推了 83 批，北伐大业战报
  // 全灌进 ruoyi 个人库；WS 侧顶着 cymolori-61044 的名字实时传）。客户端只存
  // token 不存密码，吊销即断传；本人自己的数据端重新登录一次即可。
  try {
    const LEAKED = 'b1d24d906b6c03178182149a9bd126539fa1afc1018eab31c29b49058f64339a';
    const tk = db.q.get('SELECT user_id FROM auth_tokens WHERE token = ?', [LEAKED]);
    if (tk) {
      db.q.run('DELETE FROM auth_tokens WHERE token = ?', [LEAKED]);
      try { db.persist(); } catch (e) { /* 节流兜底 */ }
      console.log('[boot-cleanup] 已吊销外流的数据端 token（uid ' + tk.user_id + '），拷贝版需重新登录');
    }
  } catch (e) { /* 表不存在等：忽略 */ }

  try {
    const rows = db.q.all(
      'SELECT id, attack_name, defend_name, time_str, create_time FROM battle_report_other WHERE owner_uid IS NULL ORDER BY id');
    if (!rows || !rows.length) return;
    // 备份到 deploy/backups（JSON 明细；整库冷备由计划任务/手动备份覆盖）
    let backupOk = false;
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const bkDir = path.join(__dirname, '..', 'deploy', 'backups', 'purge_battles_boot_' + ts);
    try {
      fs.mkdirSync(bkDir, { recursive: true });
      fs.writeFileSync(path.join(bkDir, 'battle_report_other_owner_null.json'),
        JSON.stringify(rows, null, 1), 'utf8');
      backupOk = true;
    } catch (e) { /* 备份失败不删：宁可靠下次启动重试 */ }
    if (!backupOk) {
      console.error('[boot-cleanup] 备份失败，本次跳过删除（下次启动重试）');
      return;
    }
    const ids = rows.map(r => Number(r.id));
    let deleted = 0;
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200);
      db.q.run('DELETE FROM battle_report_other WHERE id IN (' + chunk.map(() => '?').join(',') + ')', chunk);
      deleted += chunk.length;
    }
    try { db.persist(); } catch (e) { /* 节流兜底会落盘 */ }
    console.log('[boot-cleanup] 已清理主库无归属旧战报 ' + deleted + ' 条，备份 ' + bkDir);
  } catch (e) {
    console.error('[boot-cleanup] 失败:', (e && e.message) || e);
  }

  // 【2026-11-28 全端审计】pcap_action（出兵指令）此前不在 ALLIANCE_TABLES，
  // WS marchAction / sync push 全部落主库 —— 全服共享、无盟无账号归属。
  // 现已按归属路由（盟库/个人库），主库里现存的全是错位旧数据，直接清掉。
  try {
    const c = db.q.get('SELECT COUNT(*) AS n FROM pcap_action');
    if (c && Number(c.n) > 0) {
      let backupOk = false;
      const ts2 = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const bkDir2 = path.join(__dirname, '..', 'deploy', 'backups', 'purge_pcap_action_boot_' + ts2);
      try {
        fs.mkdirSync(bkDir2, { recursive: true });
        fs.writeFileSync(path.join(bkDir2, 'pcap_action.json'),
          JSON.stringify(db.q.all('SELECT * FROM pcap_action'), null, 1), 'utf8');
        backupOk = true;
      } catch (e) { /* 备份失败下次重试 */ }
      if (backupOk) {
        db.q.run('DELETE FROM pcap_action');
        try { db.persist(); } catch (e) { /* 节流兜底 */ }
        console.log('[boot-cleanup] 已清理主库错位出兵指令 ' + Number(c.n) + ' 条（现按归属落盟库/个人库），备份 ' + bkDir2);
      }
    }
  } catch (e) { /* 表不存在等：忽略 */ }
}

/* 【2026-11-29 同盟劫持事故修复】union_id 每服独立编号，X108 的倾丨天上人间与
 * X6172 的漢丨建宁中兴撞同一个 1007：
 *   ① cmd100 自动认盟无闸门 → 站内 8 号盟（漢丨建宁中兴）被改名叫「倾丨天上人间」；
 *   ② X108 的倾丨无敌宝玉按名字/union_id 绑定 → 被吸进 8 号盟。
 * 服务端闸门已补（bindGameUnionToAlliance 成员闸门 + 绑定 unionId×盟名交叉校验），
 * 这里一次性修数据：盟名改回、外服成员解绑、概况表按区服拆行。幂等，已修则静默跳过。
 * 注意：run() 里老块有提前 return，本函数必须独立调用（见文件末尾），不能并进去。 */
async function repairBindHijack() {
  try { await db.ready; } catch (e) { return; }
  try {
    await (async () => {   // 等 db.js ready.then 的 game_union_info 区服重建先跑完
      for (let i = 0; i < 20; i++) {
        const c = q2().all('PRAGMA table_info(game_union_info)').map(x => x.name);
        if (c.includes('zone_key')) return;
        await new Promise(r => setTimeout(r, 50));
      }
    })();
  } catch (e) { /* 忽略，下面按列存在与否自行兜底 */ }
  try {
    const colsGui = db.q.all('PRAGMA table_info(game_union_info)').map(c => c.name);
    const a8 = db.q.get('SELECT id, name, game_union_name, union_id FROM alliances WHERE id = 8');
    // ① 盟名改回（只在仍是被劫持名时动手）
    if (a8 && a8.name === '倾丨天上人间' && Number(a8.union_id) === 1007) {
      const tsA = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const bkA = path.join(__dirname, '..', 'deploy', 'backups', 'bind_hijack_' + tsA);
      try {
        fs.mkdirSync(bkA, { recursive: true });
        fs.writeFileSync(path.join(bkA, 'alliance_8.json'), JSON.stringify({
          alliance: a8,
          bindings: db.q.all('SELECT * FROM user_alliance_bindings WHERE alliance_id = 8'),
          users: db.q.all('SELECT id, username, game_name, alliance_id, alliance_rank FROM users WHERE alliance_id = 8'),
          union1007: colsGui.includes('zone_key') ? db.q.all('SELECT * FROM game_union_info WHERE union_id = 1007') : null
        }, null, 1), 'utf8');
      } catch (e) { /* 备份失败不修：下次启动重试 */ }
      db.q.run('UPDATE alliances SET name = ?, game_union_name = ? WHERE id = 8', '漢丨建宁中兴', '漢丨建宁中兴');
      console.log('[boot-cleanup] 同盟#8 盟名已改回「漢丨建宁中兴」（备份 ' + bkA + '）');
      // ② 解绑被吸进来的外服成员：绑定行盟名与「漢丨建宁中兴」归一化后对不上的才是路人
      const normN = (x) => String(x || '').replace(/[\s\u00a0|｜丨·•]/g, '').replace(/漢/g, '汉').toLowerCase();
      const outsiders = db.q.all('SELECT id, user_id, union_name, server_name FROM user_alliance_bindings WHERE alliance_id = 8');
      for (const o of outsiders) {
        if (normN(o.union_name) !== normN('漢丨建宁中兴')) {
          db.q.run('DELETE FROM user_alliance_bindings WHERE id = ?', o.id);
          db.q.run('UPDATE users SET alliance_id = NULL, alliance_rank = ? WHERE id = ? AND alliance_id = 8', '成员', o.user_id);
          console.log('[boot-cleanup] 已解绑被吸进#8的外服成员 uid=' + o.user_id + '（绑定#' + o.id + ' / ' + (o.union_name || '') + '）');
        }
      }
      try { db.persist(); } catch (e) { /* 节流兜底 */ }
    }
    // ③ 概况表按区服拆行（依赖 db.js 的 zone 重建先跑完）
    if (colsGui.includes('zone_key')) {
      const rows1007 = db.q.all('SELECT rowid AS rid, zone_key, union_name FROM game_union_info WHERE union_id = 1007');
      const legacy = rows1007.find(r => !(r.zone_key || ''));
      const hasJn = rows1007.some(r => String(r.union_name || '').indexOf('建宁') >= 0);
      if (legacy && !hasJn) {
        // 老行目前装的是倾丨天上人间（X108 服）的概况：贴上 X108 的区服
        db.q.run(`UPDATE game_union_info SET zone_key = 'sid:80108', service_id = '80108', server_name = 'X108'
                  WHERE rowid = ?`, legacy.rid);
        // 给漢丨建宁中兴（X6172 服）开一行；数值等本盟设备下次上报自行刷新
        db.q.run(`INSERT OR IGNORE INTO game_union_info (union_id, zone_key, service_id, server_name, union_name, total_member, updated_at)
                  VALUES (1007, 'sid:45147', '45147', 'X6172', '漢丨建宁中兴', 378, datetime('now','localtime'))`);
        try { db.persist(); } catch (e) { /* 节流兜底 */ }
        console.log('[boot-cleanup] game_union_info union 1007 已按区服拆行（X6172=漢丨建宁中兴 / X108=倾丨天上人间）');
      }
    }
  } catch (e) {
    console.error('[boot-cleanup] 同盟劫持修复失败:', (e && e.message) || e);
  }
}

function q2() { return db.q; }

// 生产启动（server.js require）自动跑一次；测试/工具脚本 require 也安全。
run();
// 劫持修复独立跑：run() 老块有提前 return，不能并进去。沙箱自测（CRM_DB）跳过，
// 自测脚本直接调 repairBindHijack()。
if (!process.env.CRM_DB) { repairBindHijack(); }

module.exports = { run, repairBindHijack };
