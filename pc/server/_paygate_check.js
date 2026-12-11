const os=require('os'),path=require('path'),fs=require('fs');
const T=path.join(os.tmpdir(),'_paygate_'+Date.now()); fs.mkdirSync(T,{recursive:true});
process.env.CRM_DB=path.join(T,'m.sqlite');
process.env.CRM_ALLIANCE_DIR=path.join(T,'a');
process.env.CRM_USER_DIR=path.join(T,'u');
const DB=require('./db');
(async()=>{
  await DB.ready;
  const pay=require('./pay');
  console.log('state=', JSON.stringify(pay.subscribeState()));
  console.log('openAt=', pay.SUBSCRIBE_OPEN_AT);
  console.log('sql now=', JSON.stringify(DB.q.get("SELECT datetime('now','localtime') AS t, datetime('2026-12-01 00:00:00') AS o")));
  process.exit(0);
})();
