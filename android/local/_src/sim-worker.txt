/* eslint-disable */
/**
 * 批量模拟工作线程：只负责把分配到的种子跑完并回传汇总，
 * 引擎在每个线程里各加载一次，避免主线程串行卡住接口。
 */
const { parentPort } = require('worker_threads');
const sim = require('./sim');

let STZB = null;
function ready() {
  if (STZB) return STZB;
  const E = sim.loadEngine();
  STZB = E.STZB;
  return STZB;
}

parentPort.on('message', (msg) => {
  try {
    const engine = ready();
    const config = msg.config;
    const seeds = msg.seeds || [];
    let A = 0, B = 0, draw = 0, roundsSum = 0;
    let lossA = 0, lossB = 0;
    for (let i = 0; i < seeds.length; i++) {
      const res = new engine.Battle(Object.assign({}, config, { seed: seeds[i] })).run();
      if (res.winner === 'A') A++;
      else if (res.winner === 'B') B++;
      else draw++;
      roundsSum += res.rounds || 0;
      // 双方损失兵力：初始兵力 - 战后剩余，用来算兵力交换比
      const tA = res.teams && res.teams.A;
      const tB = res.teams && res.teams.B;
      if (tA) lossA += Math.max(0, (Number(tA.initialTroops) || 0) - (Number(tA.troops) || 0));
      if (tB) lossB += Math.max(0, (Number(tB.initialTroops) || 0) - (Number(tB.troops) || 0));
    }
    parentPort.postMessage({ ok: true, data: { A, B, draw, roundsSum, total: seeds.length, lossA, lossB } });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: (e && e.message) || String(e) });
  }
});
