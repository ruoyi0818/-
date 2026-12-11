'use strict';
// hero_codec.js — 「代号 + 变长二进制」编码层 (任务 #30/#31/#32)
//
// 选型：真 BLOB(Uint8Array)，不叠加任何压缩（不引入 zlib）。
//   - 实测 sql.js 1.11 + 本项目 db.js 的 q.run/q.all 命名参数绑定，Buffer/Uint8Array
//     能正确写入 BLOB 列并在 getAsObject() 里以 Uint8Array 读回，export()/重导入后
//     字节完全一致。故用真 BLOB：老明文=JS 字符串、新代号=Uint8Array，按 JS 类型即可
//     无歧义区分，无需 base64 前缀，也省掉 33% 膨胀。
//   - decodeHeroes/decodeIfEncoded 对普通 JSON 字符串做 JSON.parse 兼容老数据，
//     对 Uint8Array 走二进制解码。
//
// 落盘格式（每列值 = 一个武将数组）：
//   [0] 1 字节版本头：高 4 位 VERSION、低 4 位 schema_id (1=battle, 2=team)
//   [ ] varint 顶层数组长度
//   每个武将对象：
//     [ ] 1 字节 layout_id（选中下面固化的输出键顺序；255=未知布局→整段存原文 JSON）
//     [ ] presence 位图：每个字段 2 bit
//           0=缺字段(ABSENT, 不输出键)  1=NULL(单字节语义的空值标记)
//           2=CODED(按固化类型紧凑编码) 3=RAW(值按 JSON 原文存, 保证任意数据无损)
//     [ ] 按「固化字段顺序」依次写入 CODED/RAW 字段的值
//   整数：zigzag + LEB128 varint；浮点：×100 定点后 zigzag+varint；bool：1 字节；
//   数组：长度 varint 前缀；null：NULL 状态位（无值字节）；字典缺项：降级 未知(ID)/null，绝不抛错。
//
// 字典 code_dict(kind,code,name) 经 require('./db').q 读写，放在主库全盟共用：
//   d:b:* / d:t:* 名称映射（code=关联的数字 id，name=显示名）——名称由 ID 还原，1:1
//   s:b / s:t        字符串池（code=自增序号，name=原字符串，逐字还原）
//   urlTemplate      code='0', name=带 {id} 占位的 URL 模板（从样本归纳，不硬编码）
// 字段顺序表/布局表由真实样本归纳后固化成下面的数组字面量常量，运行时绝不动态生成，
// 否则老数据解码会错位。

const VERSION = 1;
const SID = { battle: 1, team: 2 };

// ---------- 固化常量：字段顺序 + 输出键顺序布局（真实样本归纳结果） ----------
const POS = ['大营', '中军', '前锋'];                 // posName/pos 三值，下标还原
const ATTR_KEYS = ['attack', 'def', 'ruse', 'speed', 'siege']; // attrs 定点浮点键
const POINT_KEYS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];       // points 整数键

// battle 值序列顺序（34 字段并集，含 6 个可选字段；引用 id 一定排在被还原的名称之前）
const BATTLE_FIELDS = [
  'posName', 'level', 'id', 'url', 'name',
  'fullSoldier', 'curSoldier', 'siSoldier',
  'skill1Id', 'skill1Name', 'skill1Lv',
  'skill2Id', 'skill2Name', 'skill2Lv',
  'skill3Id', 'skill3Name', 'skill3Lv',
  'gearId', 'gearName', 'gearLevel',
  'attr', 'attrName',
  'a1', 'a2', 'a3', 'a4', 'a5', 'a6',
  'exp', 'attrs', 'troopCode', 'troopName', 'troopSystem', 'troopAdvance'
];

// battle 三种真实键顺序布局（0=34 字段全, 1=28 字段常见, 2=28 字段 a1 前移的旧版）
const BATTLE_LAYOUTS = [
  BATTLE_FIELDS,
  ['posName', 'level', 'id', 'url', 'name', 'fullSoldier', 'curSoldier', 'siSoldier',
    'skill1Id', 'skill1Name', 'skill1Lv', 'skill2Id', 'skill2Name', 'skill2Lv',
    'skill3Id', 'skill3Name', 'skill3Lv', 'gearId', 'gearName', 'gearLevel',
    'attr', 'attrName', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
  ['posName', 'level', 'id', 'url', 'name', 'a1', 'fullSoldier', 'curSoldier', 'siSoldier',
    'skill1Id', 'skill1Name', 'skill1Lv', 'skill2Id', 'skill2Name', 'skill2Lv',
    'skill3Id', 'skill3Name', 'skill3Lv', 'gearId', 'gearName', 'gearLevel',
    'attr', 'attrName', 'a2', 'a3', 'a4', 'a5', 'a6']
];

// team 值序列顺序（19 字段，唯一键顺序布局）
const TEAM_FIELDS = [
  'name', 'troopSystem', 'nation', 'id', 'pos', 'level', 'troop', 'troopCode',
  'troopAdvance', 'skills', 'gear', 'gearType', 'gearLevel', 'talent', 'talentId',
  'points', 'attrs', 'soldierMax', 'exp'
];
const TEAM_LAYOUTS = [TEAM_FIELDS];

// team.skills[] 子对象
const SKILL_FIELDS = ['slot', 'name', 'type', 'level', 'id'];
const SKILL_LAYOUTS = [SKILL_FIELDS];

// ---------- 固化常量：每字段类型 ----------
const D = (ref, dk) => ({ t: 'derive', ref, dk });  // 名称由 ID 还原
const I = { t: 'int' };
const S = { t: 'str' };

const BATTLE_TYPES = {
  posName: { t: 'enum', e: POS },
  level: I, id: I,
  url: { t: 'url', ref: 'id' },
  name: D('id', 'd:b:hero'),
  fullSoldier: I, curSoldier: I, siSoldier: I,
  skill1Id: I, skill1Name: D('skill1Id', 'd:b:skill'), skill1Lv: I,
  skill2Id: I, skill2Name: D('skill2Id', 'd:b:skill'), skill2Lv: I,
  skill3Id: I, skill3Name: D('skill3Id', 'd:b:skill'), skill3Lv: I,
  gearId: I, gearName: D('gearId', 'd:b:gear'), gearLevel: I,
  attr: I, attrName: D('attr', 'd:b:attr'),
  a1: I, a2: I, a3: I, a4: I, a5: I, a6: I,
  exp: I, attrs: { t: 'attrs' }, troopCode: I,
  troopName: D('troopCode', 'd:b:troopName'),
  troopSystem: D('troopCode', 'd:b:troopSys'),
  troopAdvance: I
};

const TEAM_TYPES = {
  name: S, troopSystem: S, nation: S, id: I,
  pos: { t: 'enum', e: POS }, level: I, troop: S, troopCode: I, troopAdvance: I,
  skills: { t: 'skills' },
  gear: S, gearType: S, gearLevel: I,
  talent: S, talentId: I,
  points: { t: 'points' }, attrs: { t: 'attrs' },
  soldierMax: I, exp: I
};

const SKILL_TYPES = { slot: I, name: S, type: S, level: I, id: I };

const SCHEMAS = {
  battle: { fields: BATTLE_FIELDS, types: BATTLE_TYPES, layouts: BATTLE_LAYOUTS, strNs: 's:b', sid: SID.battle },
  team:   { fields: TEAM_FIELDS,   types: TEAM_TYPES,   layouts: TEAM_LAYOUTS,   strNs: 's:t', sid: SID.team }
};
const SKILL_SCHEMA = { fields: SKILL_FIELDS, types: SKILL_TYPES, layouts: SKILL_LAYOUTS, strNs: 's:t', sid: 0 };

// ---------- 字典（内存缓存 + 持久化） ----------
let q = null;              // require('./db').q
let inited = false;
const byCode = new Map();  // kind -> Map(codeStr -> name)
const byName = new Map();  // kind -> Map(name -> codeStr)
const nextCode = new Map();// s:* 命名空间自增序号
let urlTemplate = null;

// 统计
let encodeCalls = 0, decodeCalls = 0, learnCalls = 0;
let rawBytes = 0, encodedBytes = 0, savedBytes = 0;

function dictGet(kind, code) {
  const m = byCode.get(kind);
  if (!m) return null;
  const v = m.get(String(code));
  return v === undefined ? null : v;
}

// INSERT OR IGNORE 语义：保留首次映射，保证跨进程解码稳定；冲突由 RAW 兜底，无损。
function dictPut(kind, code, name) {
  code = String(code);
  if (!byCode.has(kind)) byCode.set(kind, new Map());
  if (byCode.get(kind).has(code)) return false;
  byCode.get(kind).set(code, name);
  if (!byName.has(kind)) byName.set(kind, new Map());
  if (!byName.get(kind).has(name)) byName.get(kind).set(name, code);
  try { if (q) q.run('INSERT OR IGNORE INTO code_dict(kind,code,name) VALUES(?,?,?)', [kind, code, name]); }
  catch (_) { /* 库未就绪时仅内存，绝不抛错 */ }
  return true;
}

function intern(ns, str) {
  if (!byName.has(ns)) byName.set(ns, new Map());
  const m = byName.get(ns);
  if (m.has(str)) return Number(m.get(str));
  const code = nextCode.get(ns) || 0;
  nextCode.set(ns, code + 1);
  dictPut(ns, String(code), str);
  return code;
}

/** 幂等。必须在 db.ready 之后调用（server.js 启动流程里调用）。建立表并加载字典缓存。 */
function init() {
  if (inited) return;
  inited = true;                       // 先置位，保证任何异常下也只跑一次、永不卡死
  try {
    q = require('./db').q;
    q.run('CREATE TABLE IF NOT EXISTS code_dict (kind TEXT, code TEXT, name TEXT, PRIMARY KEY(kind,code))');
    const rows = q.all('SELECT kind,code,name FROM code_dict');
    for (const r of rows) {
      const kind = r.kind, code = String(r.code), name = r.name;
      if (!byCode.has(kind)) byCode.set(kind, new Map());
      byCode.get(kind).set(code, name);
      if (!byName.has(kind)) byName.set(kind, new Map());
      if (!byName.get(kind).has(name)) byName.get(kind).set(name, code);
      if (/^s:/.test(kind)) {
        const n = Number(code);
        if (Number.isFinite(n)) nextCode.set(kind, Math.max(nextCode.get(kind) || 0, n + 1));
      }
      if (kind === 'urlTemplate') urlTemplate = name;
    }
  } catch (e) {
    // 极早调用（db 尚未 ready）时降级为纯内存字典：编解码仍可用，只是本进程不持久化。
  }
}

function ensureInit() { if (!inited) init(); }

// ---------- 变长二进制 Writer / Reader ----------
class Writer {
  constructor() { this.b = []; }
  u8(v) { this.b.push(v & 0xff); }
  uvar(v) {
    let n = Number(v);
    if (!Number.isFinite(n) || n < 0) n = 0;
    while (n >= 128) { this.b.push((n % 128) + 128); n = Math.floor(n / 128); }
    this.b.push(n);
  }
  svar(v) { const n = Number(v); this.uvar(n >= 0 ? 2 * n : -2 * n - 1); }
  str(s) {
    const bytes = Buffer.from(String(s), 'utf8');
    this.uvar(bytes.length);
    for (let i = 0; i < bytes.length; i++) this.b.push(bytes[i]);
  }
  literal(v) { this.str(JSON.stringify(v)); }
  // 2 bit/字段，LSB 优先，每 4 个字段 1 字节
  bitmap2(states) {
    let byte = 0, bits = 0;
    for (const s of states) {
      byte |= (s & 3) << bits;
      bits += 2;
      if (bits === 8) { this.b.push(byte); byte = 0; bits = 0; }
    }
    if (bits > 0) this.b.push(byte);
  }
}

class Reader {
  constructor(u8arr) { this.b = u8arr; this.p = 0; }
  u8() { if (this.p >= this.b.length) throw new Error('EOF'); return this.b[this.p++]; }
  uvar() {
    let n = 0, mult = 1, guard = 0;
    while (true) {
      const byte = this.u8();
      n += (byte & 0x7f) * mult;
      if ((byte & 0x80) === 0) break;
      mult *= 128;
      if (++guard > 12) throw new Error('varint too long');
    }
    return n;
  }
  svar() { const zz = this.uvar(); return zz % 2 === 0 ? zz / 2 : -(zz + 1) / 2; }
  str() {
    const len = this.uvar();
    if (this.p + len > this.b.length) throw new Error('EOF str');
    const s = Buffer.from(this.b.subarray(this.p, this.p + len)).toString('utf8');
    this.p += len;
    return s;
  }
  literal() { return JSON.parse(this.str()); }
  bitmap2(n) {
    const states = [];
    let byte = 0;
    for (let i = 0; i < n; i++) {
      const shift = (i % 4) * 2;
      if (shift === 0) byte = this.u8();
      states.push((byte >> shift) & 3);
    }
    return states;
  }
}

// ---------- 归纳/布局 ----------
function findLayout(schema, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 255;
  const keys = Object.keys(obj);
  for (let i = 0; i < schema.layouts.length; i++) {
    const l = schema.layouts[i];
    if (l.length !== keys.length) continue;
    let ok = true;
    for (let j = 0; j < l.length; j++) if (l[j] !== keys[j]) { ok = false; break; }
    if (ok) return i;
  }
  return 255;
}

function isValidAttrs(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (Object.keys(v).length !== ATTR_KEYS.length) return false;
  for (const k of ATTR_KEYS) if (!(k in v) || typeof v[k] !== 'number' || !isFinite(v[k])) return false;
  return true;
}
function isValidPoints(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  if (Object.keys(v).length !== POINT_KEYS.length) return false;
  for (const k of POINT_KEYS) if (!(k in v) || !Number.isInteger(v[k])) return false;
  return true;
}

// 计算字段状态：0 缺 / 1 null / 2 CODED / 3 RAW
function computeState(schema, key, obj) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return 0;
  const val = obj[key];
  if (val === null) return 1;
  const spec = schema.types[key];
  switch (spec.t) {
    case 'derive': {
      const rec = dictGet(spec.dk, obj[spec.ref]);
      return rec === val ? 2 : 3;
    }
    case 'url': {
      const rec = urlTemplate ? urlTemplate.replace('{id}', String(obj[spec.ref])) : null;
      return rec === val ? 2 : 3;
    }
    case 'enum': return spec.e.indexOf(val) >= 0 ? 2 : 3;
    case 'str': return typeof val === 'string' ? 2 : 3;
    case 'int': return Number.isInteger(val) ? 2 : 3;
    case 'fixed': return typeof val === 'number' && isFinite(val) ? 2 : 3;
    case 'bool': return typeof val === 'boolean' ? 2 : 3;
    case 'attrs': return isValidAttrs(val) ? 2 : 3;
    case 'points': return isValidPoints(val) ? 2 : 3;
    case 'skills': return Array.isArray(val) ? 2 : 3;
    default: return 3;
  }
}

function writeCoded(w, schema, key, val) {
  const spec = schema.types[key];
  switch (spec.t) {
    case 'int': w.svar(val); break;
    case 'fixed': w.svar(Math.round(val * 100)); break;   // 浮点 ×100 定点
    case 'bool': w.u8(val ? 1 : 0); break;                // bool 单字节
    case 'str': w.uvar(intern(schema.strNs, val)); break; // 字符串池代号
    case 'enum': w.u8(spec.e.indexOf(val)); break;        // 下标还原
    case 'derive': break;                                 // 0 字节，名称由 ID 还原
    case 'url': break;                                    // 0 字节，URL 由模板+id 还原
    case 'attrs': for (const k of ATTR_KEYS) w.svar(Math.round(val[k] * 100)); break;
    case 'points': for (const k of POINT_KEYS) w.svar(val[k]); break;
    case 'skills':
      w.uvar(val.length);
      for (const s of val) encodeObject(w, SKILL_SCHEMA, s);
      break;
    default: throw new Error('unknown type ' + spec.t);
  }
}

function readCoded(r, schema, key, ctx) {
  const spec = schema.types[key];
  switch (spec.t) {
    case 'int': return r.svar();
    case 'fixed': return r.svar() / 100;
    case 'bool': return r.u8() ? true : false;
    case 'str': {
      const c = r.uvar();
      const v = dictGet(schema.strNs, c);
      return v === null ? '未知(' + c + ')' : v;   // 字典缺项降级，绝不抛错
    }
    case 'enum': { const v = spec.e[r.u8()]; return v === undefined ? null : v; }
    case 'derive': {
      const rv = ctx[spec.ref];
      const v = dictGet(spec.dk, rv);
      return v === null ? '未知(' + rv + ')' : v;
    }
    case 'url': {
      const rv = ctx[spec.ref];
      return urlTemplate ? urlTemplate.replace('{id}', String(rv)) : null;
    }
    case 'attrs': { const o = {}; for (const k of ATTR_KEYS) o[k] = r.svar() / 100; return o; }
    case 'points': { const o = {}; for (const k of POINT_KEYS) o[k] = r.svar(); return o; }
    case 'skills': {
      const n = r.uvar();
      const a = [];
      for (let i = 0; i < n; i++) a.push(decodeObject(r, SKILL_SCHEMA));
      return a;
    }
    default: return null;
  }
}

function encodeObject(w, schema, obj) {
  const layoutIdx = findLayout(schema, obj);
  w.u8(layoutIdx);
  if (layoutIdx === 255) { w.str(JSON.stringify(obj)); return; } // 未知布局：原文兜底，无损
  const states = [];
  for (const key of schema.fields) states.push(computeState(schema, key, obj));
  w.bitmap2(states);
  for (let i = 0; i < schema.fields.length; i++) {
    const key = schema.fields[i], s = states[i];
    if (s === 2) writeCoded(w, schema, key, obj[key]);
    else if (s === 3) w.literal(obj[key]);
  }
}

function decodeObject(r, schema) {
  const layoutIdx = r.u8();
  if (layoutIdx === 255) return JSON.parse(r.str());
  const order = schema.layouts[layoutIdx] || schema.fields;
  const states = r.bitmap2(schema.fields.length);
  const vals = {};
  for (let i = 0; i < schema.fields.length; i++) {
    const key = schema.fields[i], s = states[i];
    if (s === 0) continue;
    if (s === 1) { vals[key] = null; continue; }
    if (s === 3) { vals[key] = r.literal(); continue; }
    vals[key] = readCoded(r, schema, key, vals);   // vals 作 ctx：引用 id 已在前面解出
  }
  const out = {};
  for (const k of order) if (Object.prototype.hasOwnProperty.call(vals, k)) out[k] = vals[k];
  for (const k of schema.fields) if (!(k in out) && Object.prototype.hasOwnProperty.call(vals, k)) out[k] = vals[k];
  return out;
}

// ---------- 学习 ----------
function parseValue(value) {
  if (typeof value === 'string') return JSON.parse(value);
  if (value instanceof Uint8Array) throw new Error('hero_codec: 传入的是已编码 BLOB，不能当明文学习/编码');
  return value;
}

function urlOf(tpl, id) { return tpl.replace('{id}', String(id)); }

// 从一条 url 归纳模板：把代表武将 id 的数字替换成 {id} 占位。
// 注意 id=0 的守军 url 是 ...card_medium_0.jpg?gameid=g10，其中 "0" 还会出现在 g0 / g10 里；
// 不能用首次 indexOf，必须把 id 当成「前后不接字母/数字的整段数字」来定位（card_medium_<id> 那一段），
// 否则会归纳出 https://g{id}...card_medium_0.jpg 这种错误模板。取最后一个合法位置最稳。
function inductUrlTemplate(url, id) {
  const s = String(id);
  let best = -1, from = 0;
  while (true) {
    const idx = url.indexOf(s, from);
    if (idx < 0) break;
    const before = idx === 0 ? '' : url[idx - 1];
    const after = idx + s.length < url.length ? url[idx + s.length] : '';
    if (!/[A-Za-z0-9]/.test(before) && !/[0-9]/.test(after)) best = idx;
    from = idx + 1;
  }
  if (best < 0) return null;
  return url.slice(0, best) + '{id}' + url.slice(best + s.length);
}

/** 从明文样本学习名称映射 + URL 模板 + 字符串池，写入 code_dict。encodeHeroes 内部会自动调用。 */
function learnFrom(kind, value) {
  learnCalls++;
  const schema = SCHEMAS[kind];
  if (!schema) throw new Error('hero_codec.learnFrom: unknown kind ' + kind);
  let arr;
  try { arr = parseValue(value); } catch (_) { return stats(); }
  if (!Array.isArray(arr)) return stats();
  ensureInit();
  for (const hero of arr) {
    if (!hero || typeof hero !== 'object' || Array.isArray(hero)) continue;
    for (const key of schema.fields) {
      const spec = schema.types[key];
      const val = hero[key];
      if (val === undefined || val === null) continue;
      if (spec.t === 'derive') {
        const rv = hero[spec.ref];
        if (rv !== undefined && rv !== null && typeof val === 'string' && val.length > 0) {
          dictPut(spec.dk, rv, val);
        }
      } else if (spec.t === 'url') {
        if (urlTemplate === null && typeof val === 'string' && val.length > 0) {
          const rv = hero[spec.ref];
          if (rv !== undefined && rv !== null) {
            const tpl = inductUrlTemplate(val, rv);
            // 校验模板确实能还原本条，避免误归纳
            if (tpl && urlOf(tpl, rv) === val) {
              dictPut('urlTemplate', '0', tpl);
              urlTemplate = tpl;
            }
          }
        }
      } else if (spec.t === 'str') {
        if (typeof val === 'string') intern(schema.strNs, val);
      } else if (spec.t === 'skills' && Array.isArray(val)) {
        for (const s of val) {
          if (!s || typeof s !== 'object') continue;
          for (const sk of SKILL_SCHEMA.fields) {
            if (SKILL_SCHEMA.types[sk].t === 'str' && typeof s[sk] === 'string') {
              intern(SKILL_SCHEMA.strNs, s[sk]);
            }
          }
        }
      }
    }
  }
  return stats();
}

// ---------- 对外 API ----------
/** kind: 'battle' | 'team'；value: JSON 字符串或已解析对象；返回 Buffer(BLOB)；失败抛错。 */
function encodeHeroes(kind, value) {
  ensureInit();
  const schema = SCHEMAS[kind];
  if (!schema) throw new Error('hero_codec.encodeHeroes: unknown kind ' + kind);
  const arr = parseValue(value);
  if (!Array.isArray(arr)) throw new Error('hero_codec.encodeHeroes: value 必须是数组');
  learnFrom(kind, arr);                       // 自动学习，保证字典先于编码就绪
  const w = new Writer();
  w.u8((VERSION << 4) | schema.sid);          // 1 字节版本头
  w.uvar(arr.length);                         // 数组长度前缀
  for (const h of arr) encodeObject(w, schema, h);
  const buf = Buffer.from(w.b);
  encodeCalls++;
  try {
    const raw = Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    rawBytes += raw; encodedBytes += buf.length; savedBytes += raw - buf.length;
  } catch (_) { /* 统计失败不影响编码 */ }
  return buf;                                 // 真 BLOB：调用方以 Uint8Array 绑定写入
}

/** v: Buffer/Uint8Array(代号化) 或 普通 JSON 字符串(兼容老数据)；返回完全同构的对象/数组；无法解析返回 null。 */
function decodeHeroes(v) {
  decodeCalls++;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return null; } }
  if (v instanceof Uint8Array) return binaryDecode(v);
  return null;
}

/** 同上但保证返回对象；给 JSON 字符串时直接 JSON.parse。可直接替换 db.parseHeroJson。 */
function decodeIfEncoded(v) {
  if (v === null || v === undefined || v === '') return [];
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return []; } }
  if (v instanceof Uint8Array) { const d = binaryDecode(v); return d === null ? [] : d; }
  return (v && typeof v === 'object') ? v : [];
}

function binaryDecode(u8arr) {
  ensureInit();
  const r = new Reader(u8arr);
  try {
    const header = r.u8();
    if ((header >> 4) !== VERSION) return null;
    const sid = header & 0x0f;
    const schema = sid === SID.battle ? SCHEMAS.battle : sid === SID.team ? SCHEMAS.team : null;
    if (!schema) return null;
    const n = r.uvar();
    if (n > 100000) return null;
    const arr = [];
    for (let i = 0; i < n; i++) arr.push(decodeObject(r, schema));
    return arr;
  } catch (_) { return null; }
}

function stats() {
  let dictRows = 0;
  for (const m of byCode.values()) dictRows += m.size;
  return { dictRows, encodeCalls, decodeCalls, learnCalls, rawBytes, encodedBytes, savedBytes };
}

module.exports = { init, encodeHeroes, decodeHeroes, decodeIfEncoded, learnFrom, stats };
// 内部常量（仅供自测打印/核对，不属于对外 API）
module.exports._internals = {
  VERSION, SID, POS, ATTR_KEYS, POINT_KEYS,
  BATTLE_FIELDS, BATTLE_LAYOUTS, BATTLE_TYPES,
  TEAM_FIELDS, TEAM_LAYOUTS, TEAM_TYPES,
  SKILL_FIELDS, SKILL_LAYOUTS, SKILL_TYPES, inductUrlTemplate
};
