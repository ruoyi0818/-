const fs=require('fs'),os=require('os'),path=require('path');
const TMP=path.join(os.tmpdir(),'_wxdemo3_'+Date.now()); fs.mkdirSync(TMP,{recursive:true});
process.env.CRM_DB=path.join(TMP,'m.sqlite');
process.env.CRM_ALLIANCE_DIR=path.join(TMP,'a');
process.env.CRM_USER_DIR=path.join(TMP,'u');
process.env.WECHAT_TOKEN='demo';
(async()=>{
  const DB=require('./db'); await DB.ready;
  DB.run(`CREATE TABLE IF NOT EXISTS alliances (id INTEGER PRIMARY KEY, name TEXT, public_id TEXT, parent_id INTEGER DEFAULT 0, org_type TEXT DEFAULT 'alliance', data_root_id INTEGER)`);
  DB.run("INSERT INTO alliances (id,name,public_id,parent_id,org_type) VALUES (1,'汉｜洛阳','X6172-LKDN',0,'alliance')");
  const w=require('./wechat');
  console.log('---- 全新用户直接发「队伍 张三」 ----');
  console.log(w.handleCommand('oNew','队伍 张三'));
  console.log('\n---- 发错同盟号 ----');
  console.log(w.handleCommand('oNew','同盟 X9999-ZZZZ'));
  process.exit(0);
})();
