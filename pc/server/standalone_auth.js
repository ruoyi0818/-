
// 单机版身份注入模块
// install() 在模块加载时调用，只做内存里的 token 直通；
// 🔴 postInit() 必须在 bootstrap 里 features.init() 之后调用 —— users/auth_tokens 是
// features.init() 才建的表，太早写库会被 catch 吞掉；数据纪元确认也必须在那时登记，
// 否则名单/战报等抓取帧会被 server.js 的 epoch 闸门整批拒收（rejected:"epoch"）。
'use strict';
const USER = {"id": 9001, "username": "standalone", "nickname": "本机", "game_name": "本机玩家", "alliance_id": 1, "member_level": 9, "platform_role": "站长", "status": "active"};
const TOKEN = 'local-demo-token';
function install(features, DB) {
  try {
    const orig = features.userFromToken;
    if (orig) {
      features.userFromToken = function(token) {
        if (token === TOKEN) return USER;
        return orig.apply(this, arguments);
      };
    }
    console.log('[单机] 本地身份已注入 token=%s', TOKEN);
  } catch (e) { console.log('[单机] 注入失败:', e.message); }
  return { token: TOKEN, user: USER };
}
function postInit(DB) {
  try {
    const q = DB.q || DB;
    const now = new Date().toISOString();
    let row = null;
    try { row = q.get('select id from users where id=?', [USER.id]); } catch(e){}
    if (!row) {
      try {
        q.run(`INSERT INTO users
               (id,username,password_hash,nickname,game_name,game_id,server,alliance_id,member_level,platform_role,status,created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [USER.id, USER.username, 'offline', USER.nickname, USER.game_name,
           'standalone', '本机', USER.alliance_id, USER.member_level,
           USER.platform_role, USER.status, now]);
        console.log('[单机] 本地账号已入库 uid=%s', USER.id);
      } catch(e) { console.log('[单机] 建账号失败:', e.message); }
    }
    try {
      q.run(`INSERT OR REPLACE INTO auth_tokens (token,user_id,expires_at,created_at) VALUES (?,?,?,?)`,
            [TOKEN, USER.id, 4102444800000, now]);
    } catch(e) { console.log('[单机] token 入库失败:', e.message); }
    // 数据纪元确认：单机库本来就是空的，直接登记为已确认，名单才能入库
    try {
      const epoch = String(DB.DATA_EPOCH || 'reset-20261209-1');
      q.run(`CREATE TABLE IF NOT EXISTS data_epoch_ack (
              user_id INTEGER PRIMARY KEY, epoch TEXT NOT NULL, updated_at TEXT)`);
      q.run(`INSERT OR REPLACE INTO data_epoch_ack (user_id,epoch,updated_at) VALUES (?,?,?)`,
            [USER.id, epoch, now]);
      console.log('[单机] 数据纪元已确认 epoch=%s', epoch);
    } catch(e) { console.log('[单机] 纪元确认失败:', e.message); }
  } catch (e) { console.log('[单机] 身份初始化失败:', e.message); }
}
module.exports = { install, postInit, TOKEN, USER };
