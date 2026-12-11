// net.js / tls.js — 浏览器版空壳
// 只有 mailer.js（发周报邮件）用得到，手机单机模式下不联网发信，直接抛错让上层
// 走「发送失败」分支即可，不影响任何本地功能。

function notSupported(name) {
  return function () { throw new Error(name + ' 在单机模式不可用（不会真的建连接）'); };
}

module.exports = {
  connect: notSupported('net.connect'),
  createConnection: notSupported('net.createConnection'),
  createServer: notSupported('net.createServer'),
  Socket: function Socket() { this.write = () => false; this.end = () => {}; this.on = () => this; },
  isIP: () => 0,
  isIPv4: () => false,
  isIPv6: () => false,
};
