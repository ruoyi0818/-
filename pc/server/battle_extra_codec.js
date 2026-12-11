/* battle_extra_codec.js — 战报附加字段的字典代号化（2026-12-01）
 * ================================================================
 * battle_report_other.battle_extra 原本是明文 JSON：
 *   {"resType":11,"cityType":4,"battleScenes":4,"wid":10511164,
 *    "nationInfo":"26,1010,唐,17,16,0,商,12","attackBaseHeroId":100020,...}
 * 实测 5000 行样本里 75.4% 的字节都是**键名**，而键集合只有 28 个、
 * 前 9 个在 100% 的行里都出现 —— 典型的可以换成位置代号的场景。
 *
 * 代号化后存成：H[10511164,100020,41,4032,505,11,"26,1010,唐,17,16,0,商,12",4,4,...]
 *   H[ 前缀 = 本站私有格式；数组下标 = KEYS 里的位置；值本身原样保留。
 *   尾部缺失的字段直接截断（战报里绝大多数行只有前 9~11 个字段）。
 *   实测这一步把 battle_extra 从 6.33MB 压到约 1.6MB（再叠加 brotli）。
 *
 * 兼容策略：decode() 同时认三种形态 ——
 *   H[...]  当前代号格式
 *   {...}   历史明文 JSON（老库、老数据端上报）
 *   其它    原样返回 null（调用方本来就有 try/catch 兜底）
 * 遇到不认识的键（将来数据端加了新字段）encode() 直接退回 JSON，
 * 保证「新字段绝不因为没登记而丢失」。
 */

// 按出现频率降序：越靠前越常出现，尾部 null 截断就越容易命中
const KEYS = [
  'wid', 'attackBaseHeroId', 'attackBaseLevel', 'attackMerit', 'defendMerit',
  'resType', 'nationInfo', 'cityType', 'battleScenes',
  'defendBaseHeroId', 'defendBaseLevel', 'fightType', 'blockId', 'attackerXwc',
  'isNpc', 'defenderXwc', 'attackFightEventCount', 'nightMode', 'garrison',
  'defendFightEventCount', 'bandit', 'techQuanXiang', 'attackArmyGroup',
  'defendArmyGroup', 'attackFightEventFacade', 'defendFightEventFacade',
  'referenceCount', 'techJianJun'
];
const IDX = new Map(KEYS.map((k, i) => [k, i]));
// 前缀只放 'H'：后面紧跟的 '[' 来自 JSON.stringify(arr)，合起来就是 "H[...]"
const PREFIX = 'H';

/** 对象 → 存储串。有未登记键则退回 JSON（宁可不压，也不能丢字段） */
function encode(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const keys = Object.keys(obj);
  if (!keys.length) return null;
  for (const k of keys) if (!IDX.has(k)) return JSON.stringify(obj);
  const arr = new Array(KEYS.length).fill(null);
  for (const k of keys) arr[IDX.get(k)] = obj[k];
  let n = arr.length;
  while (n > 0 && (arr[n - 1] === null || arr[n - 1] === undefined)) n--;
  if (!n) return null;
  return PREFIX + JSON.stringify(arr.slice(0, n));
}

/** 存储串 → 对象（兼容历史明文 JSON） */
function decode(text) {
  if (!text) return null;
  if (typeof text === 'object') return Array.isArray(text) ? null : text;
  const s = String(text);
  if (s.slice(0, 2) === 'H[') {
    let arr;
    try { arr = JSON.parse(s.slice(1)); } catch (_) { return null; }
    if (!Array.isArray(arr)) return null;
    const out = {};
    for (let i = 0; i < arr.length && i < KEYS.length; i++) {
      if (arr[i] !== null && arr[i] !== undefined) out[KEYS[i]] = arr[i];
    }
    return out;
  }
  try {
    const p = JSON.parse(s);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
  } catch (_) { return null; }
}

/** 是否已是代号格式（统计/迁移脚本用） */
function isCoded(text) {
  return typeof text === 'string' && text.slice(0, 2) === 'H[';
}

module.exports = { KEYS, encode, decode, isCoded, PREFIX };
