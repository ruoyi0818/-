// tls.js — 浏览器版空壳（同 net.js，只为发邮件路径存在）
module.exports = {
  connect: function () { throw new Error('tls.connect 在单机模式不可用'); },
  createSecureContext: function () { return {}; },
  TLSSocket: function TLSSocket() { this.write = () => false; this.end = () => {}; this.on = () => this; },
};
