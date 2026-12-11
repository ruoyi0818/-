const fs=require('fs'),os=require('os'),path=require('path');
const TMP=path.join(os.tmpdir(),'_wxdbg_'+Date.now()); fs.mkdirSync(TMP,{recursive:true});
process.env.CRM_DB=path.join(TMP,'m.sqlite');
process.env.CRM_ALLIANCE_DIR=path.join(TMP,'a');
process.env.CRM_USER_DIR=path.join(TMP,'u');
process.env.WECHAT_TOKEN='t';
(async()=>{
  const DB=require('./db'); await DB.ready;
  const w=require('./wechat');
  console.log('tables:', DB.q.all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'wechat%'").map(r=>r.name));
  try { console.log('code=', JSON.stringify(w.ensureUserCode(700))); } catch(e){ console.log('ERR', e.message); }
  console.log('rows:', JSON.stringify(DB.q.all('SELECT * FROM wechat_codes')));
  console.log('direct insert test:');
  try { DB.q.run("INSERT INTO wechat_codes (user_id,code,created_at) VALUES (1,'12345678','x')"); console.log(' ok'); } catch(e){ console.log(' ERR', e.message); }
  process.exit(0);
})();
