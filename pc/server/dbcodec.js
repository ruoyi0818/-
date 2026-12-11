/* dbcodec.js — 数据库文件的存储编解码（2026-12-01）
 * ================================================================
 * 背景：这块盘写 139MB 的盟库要 87~258 秒，17 个库一轮落盘能把磁盘占满，
 * 期间 HTTP 全部超时（12-01 整站僵死事故）。数据库里本来就有大量重复内容
 * （武将名/战法名/同盟名在同一份战报里反复出现），直接落明文非常浪费。
 *
 * 存储格式（私有，只有本站能读）：
 *     "STZDB1" + <1 字节算法标记> + <压缩体>
 *   标记 0 = 原样（小库，或压不动的高熵数据）
 *        1 = gzip（2026-12-01 第一版的产物，只为向后兼容保留）
 *        2 = brotli（当前格式）
 *
 * 为什么选 brotli：同一个盟库（VACUUM 后 40.5MB）实测
 *     gzip-6   10.19MB / 0.93s
 *     brotli-5  6.38MB / 1.55s   ← 多花 0.6 秒省 37% 体积
 *     brotli-9  5.88MB / 4.85s   （只再省 0.5MB，不值得）
 * 对这块慢盘来说，落盘量少 4MB 比省 0.6 秒重要得多。
 *
 * 兼容：decode() 认不出魔数就原样返回，所以老的明文 .sqlite、老的 gzip 包
 *       都能直接读，不需要一次性停机迁移 —— 只有落盘时才会被写成新格式。
 *
 * 对外只暴露 encode / encodeAsync / decode / decodeDeep / isPacked /
 *   readDbFileSync / packInfo / MAGIC。
 */
const fs = require('fs');
const zlib = require('zlib');

const MAGIC = Buffer.from('STZDB1', 'ascii');
const ALGO_RAW = 0, ALGO_GZIP = 1, ALGO_BROTLI = 2;
const BR_QUALITY = 5;
const BR_OPTS = { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BR_QUALITY } };

function wrap(algo, body, rawLen) {
  if (!body || body.length >= rawLen) return Buffer.concat([MAGIC, Buffer.from([ALGO_RAW]), body]);
  return Buffer.concat([MAGIC, Buffer.from([algo]), body]);
}

/** 明文 sqlite 字节 → 存储用压缩包（同步版：退出/备份等一次性场景） */
function encode(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (raw.length < 512) return Buffer.concat([MAGIC, Buffer.from([ALGO_RAW]), raw]);
  let body = null;
  try { body = zlib.brotliCompressSync(raw, BR_OPTS); } catch (_) {
    try { body = zlib.gzipSync(raw, { level: 6 }); return wrap(ALGO_GZIP, body, raw.length); } catch (_) { body = null; }
  }
  return wrap(ALGO_BROTLI, body, raw.length);
}

/** encode 的异步版：正式落盘走这个，压缩不占事件循环 */
function encodeAsync(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (raw.length < 512) {
    return Promise.resolve(Buffer.concat([MAGIC, Buffer.from([ALGO_RAW]), raw]));
  }
  return new Promise((resolve) => {
    zlib.brotliCompress(raw, BR_OPTS, (err, body) => {
      if (err || !body) {
        // brotli 失败（极少见）退回 gzip，再不行就原样存
        return zlib.gzip(raw, { level: 6 }, (e2, gz) => {
          resolve(e2 || !gz ? Buffer.concat([MAGIC, Buffer.from([ALGO_RAW]), raw])
            : wrap(ALGO_GZIP, gz, raw.length));
        });
      }
      resolve(wrap(ALGO_BROTLI, body, raw.length));
    });
  });
}

/** 存储字节 → 明文 sqlite（认不出魔数＝历史明文文件，原样返回） */
function decode(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (!(b.length > MAGIC.length && b.slice(0, MAGIC.length).equals(MAGIC))) return b;
  const algo = b[MAGIC.length];
  const body = b.slice(MAGIC.length + 1);
  if (algo === ALGO_RAW) return body;
  if (algo === ALGO_GZIP) return zlib.gunzipSync(body);
  if (algo === ALGO_BROTLI) return zlib.brotliDecompressSync(body);
  // 未知标记：当成 gzip 试一次，不行就原样返回让上层报错
  try { return zlib.gunzipSync(body); } catch (_) { return b; }
}

function isPacked(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.length > MAGIC.length && b.slice(0, MAGIC.length).equals(MAGIC);
}

/* 下载/恢复用的「深度解码」：历史产物有三种形态，全部还原成明文 SQLite。
 *   1) STZDB1 包（当前落盘格式）        → decode
 *   2) 纯 gzip（2026-12 之前的盟库备份 .sqlite.gz）→ 先 gunzip 再 decode
 *   3) 明文 sqlite（最老的备份/外部导入） → 原样
 * 用户点「下载数据库」时走这里，拿到的是能用任何 SQLite 工具打开的 .sqlite。 */
function decodeDeep(buf) {
  let b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b) {
    try { b = zlib.gunzipSync(b); } catch (_) { return b; }
  }
  return decode(b);
}

/** 读一个库文件并解压；文件不存在返回 null */
function readDbFileSync(fp) {
  if (!fs.existsSync(fp)) return null;
  const raw = fs.readFileSync(fp);
  try { return decode(raw); } catch (e) {
    // 解压失败（写坏/被截断）时原样返回，让上层按「数据库无法读取」处理
    console.error('[dbcodec] 解压失败 ' + fp + ':', (e && e.message) || e);
    return raw;
  }
}

/** 统计口径：磁盘占用（压缩后）与是否已压缩 */
function packInfo(fp) {
  try {
    const st = fs.statSync(fp);
    const head = Buffer.alloc(8);
    const fd = fs.openSync(fp, 'r');
    try { fs.readSync(fd, head, 0, 8, 0); } catch (_) {}
    fs.closeSync(fd);
    return { bytes: st.size, packed: isPacked(head) };
  } catch (_) { return { bytes: 0, packed: false }; }
}

module.exports = { MAGIC, ALGO_RAW, ALGO_GZIP, ALGO_BROTLI, encode, encodeAsync, decode, decodeDeep, isPacked, readDbFileSync, packInfo };
