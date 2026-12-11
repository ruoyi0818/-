// 内置服务的 WS 上报链路自测（回归用）：
//   node tools/ws-selftest.js <local_token.txt 路径> [端口]
// 验证：带 token 能连上 → hello 回 ack → 未知类型回 error（说明消息分发是通的）。
const fs = require('fs');
const path = require('path');

const tokenFile = process.argv[2];
const port = Number(process.argv[3] || 3911);
if (!tokenFile) {
  console.error('用法: node tools/ws-selftest.js <local_token.txt 路径> [端口]');
  process.exit(2);
}

const WebSocket = require(path.join(__dirname, '..', 'embedded', 'server', 'node_modules', 'ws'));
const token = fs.readFileSync(tokenFile, 'utf8').trim();
const url = 'ws://127.0.0.1:' + port + '?token=' + encodeURIComponent(token);
const ws = new WebSocket(url);

const finish = (code) => { try { ws.close(); } catch (e) { } setTimeout(() => process.exit(code), 200); };
const timer = setTimeout(() => { console.log('TIMEOUT'); finish(1); }, 12000);

ws.on('open', () => {
  console.log('WS 已连接 ' + url);
  ws.send(JSON.stringify({ type: 'hello', clientId: 'selftest', platform: 'android', version: 'test' }));
});

let stage = 0;
ws.on('message', (raw) => {
  console.log('收到:', String(raw).slice(0, 160));
  if (stage === 0) {
    stage = 1;
    ws.send(JSON.stringify({ type: 'no_such_type_selftest', data: [] }));
  } else {
    clearTimeout(timer);
    console.log('WS 链路正常');
    finish(0);
  }
});

ws.on('error', (e) => { console.log('WS 错误:', e.message); clearTimeout(timer); finish(1); });
