// os.js — 浏览器版 os
// sim.js 用 os.cpus().length 决定并发 worker 数；手机上是跑在一条 JS 线程里的，
// 所以固定返回 2，让并行度降到最低（避免同一线程里开一堆「伪线程」把内存撑爆）。

module.exports = {
  cpus: () => [{ model: 'android', speed: 2000, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } },
    { model: 'android', speed: 2000, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }],
  totalmem: () => 4 * 1024 * 1024 * 1024,
  freemem: () => 2 * 1024 * 1024 * 1024,
  hostname: () => 'localhost',
  platform: () => 'android',
  arch: () => 'arm64',
  type: () => 'Android',
  release: () => '0',
  uptime: () => (typeof performance !== 'undefined' ? performance.now() / 1000 : 0),
  tmpdir: () => '/tmp',
  homedir: () => '/app',
  EOL: '\n',
};
