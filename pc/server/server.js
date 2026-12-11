// server.js — ALLIANCE OPS Node.js backend 主入口
// HTTP (Express) + WebSocket (ws) 同端口

/* 【2026-12-01】teamUser 重推熔断表：clientId -> { sig, at }
 * 数据端在服务端响应慢时会无限重推同一批成员快照，每次都要写库 + 落盘，
 * 形成「越慢越推、越推越慢」的正反馈直到整站不可用。见 case 'teamUser' 注释。 */
const TU_GUARD = new Map();
/* 跨盟拦截的日志/广播节流：clientId|type|reason -> 上次落日志时间 */
const GATE_LOG = new Map();

/* ============================================================
 * 【2026-12-04 强制升级闸门 / 2026-12-09 版本文案动态化】
 * 这次清库换了客户端本地库路径（capture.db → capture_v2.db），旧客户端即使连上来
 * 也没有可用的数据结构，上报上来的都是「旧库读出来的旧世界」。所以：
 *   - hello 里带 vc（versionCode，新客户端才有）且 < MIN_CLIENT_VC → 标记 legacy；
 *   - legacy 连接只放行 hello/heartbeat（保持能收热更通知），其余上报一律拒收。
 * 老客户端不带 vc → 同样按 legacy 处理；它能走 HTTP 热更通道（release.enforce
 * 白名单里各端 update 接口始终可达），热更后的前端会弹「必须升级」。
 *
 * 🔴【2026-12-09】版本号不再写死在代码里：对外版本已重排为 1.0.0.0/vc84，
 * 文案若还写 2.1.9 会和公告/下载页互相矛盾。改为从 deploy/app_versions.json
 * 现读现用；MIN_CLIENT_VC 保持 82 是「清库后最低可兼容版本」的下限，不是当前版本，
 * 提到 84 会把 2.2.0/vc83（同一份代码，仅版本号重排前）的用户误拦。
 * ============================================================ */
// 注意：本段位于文件顶部，path/fs 常量在下方 45 行才声明，
// 这里必须用 require 直接取，不能引用 path 变量（否则 TDZ 启动崩溃）。
const APP_VERSIONS_FILE = require('path').join(__dirname, '..', 'deploy', 'app_versions.json');
const MIN_CLIENT_VC = 82;
function forceUpdateMsg() {
  let name = '1.0.0.0', code = 0;
  try {
    const j = JSON.parse(require('fs').readFileSync(APP_VERSIONS_FILE, 'utf8'));
    const a = (j && j.apps && j.apps.android) || {};
    if (a.versionName) name = String(a.versionName);
    code = Number(a.versionCode) || 0;
  } catch (e) { /* 读不到配置时用兜底版本，不影响闸门工作 */ }
  return {
    type: 'forceUpdate',
    code: 'CLIENT_TOO_OLD',
    minVc: MIN_CLIENT_VC,
    versionCode: code,
    versionName: name,
    url: '/download/android?v=' + encodeURIComponent(name),
    detail: '本次为强制升级：旧客户端不再接收任何数据，请更新到 ALLIANCE OPS ' + name + ' 后重新抓取。',
  };
}

/* teamUser 写入合并：clientId -> { snapDate, list, at, timer }
 * 客户端分页抓名单时人数一页页涨（191→380），每页都整批 DELETE+INSERT +
 * carryOverTeamUserFields，实测把事件循环压到延迟 238 秒、HTTP 全超时。
 * 同一设备 4 秒内的连续帧只保留最后一份，到期统一写一次。 */
const TU_PENDING = new Map();
const TU_MERGE_MS = 4000;

/* 不需要登录、也不需要版本校验的消息类型：连接保活与探测。
 * 提到顶部是因为「强制升级闸门」要在频道/聊天分发之前就判，晚了老客户端
 * 还能通过 chat/channel 通道往库里写东西。 */
const PUBLIC_KINDS = new Set(['hello', 'heartbeat', 'frameProbe', 'pcap_stats']);

const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');

const db = require('./db');
const allianceScope = require('./alliance_scope');
const dataGate = require('./data_gate');
const backup = require('./backup');
const jobs = require('./job_slices');
const pay = require('./pay');
const gameRouter = require('./api/game');
const roleRouter = require('./api/role');
const homeRouter = require('./api/home');
const features = require('./features');
// [单机版] 注入固定本地身份，免账号直通
try { require('./standalone_auth').install(features, db); } catch(e) { console.log('[单机] load err', e.message); }
const extras = require('./extras');
const account = require('./account_system');
const search = require('./search');
const trend = require('./trend');
const alert = require('./alert');
const mapinfo = require('./mapinfo');
const weekly = require('./weekly');
const league = require('./league');
const clientlog = require('./clientlog');
const bus = require('./bus');
const admin = require('./admin');
const music = require('./music');
const compare = require('./compare');
const lineups = require('./lineups');
const simRouter = require('./api/sim');
const march = require('./march');
const landPush = require('./land_push');
require('./boot_cleanup');   // 【2026-11-28】启动清理主库无归属旧战报（CRM_DB 沙箱自动跳过）
const hotSign = require('./hot_sign');
const bfExec = require('./battlefield_exec');
const command = require('./command');
const visit = require('./visit');
const guard = require('./guard');
const sync = require('./sync');
const heroCodec = require('./hero_codec');
const v1 = require('./v1_core');
const v1routes = require('./v1_routes');
const commandV2 = require('./command_v2');
const channel = require('./channel');
const chat = require('./chat');
const governance = require('./governance');
const v1Plus = require('./v1_plus');
const release = require('./release');
const downloadHub = require('./download_hub');
const publicTeams = require('./public_teams');
const automation = require('./automation');

const PORT = process.env.PORT || 3000;

// CommonJS 不支持 top-level await，用 async IIFE 等 db 初始化
(async function bootstrap() {
  await db.ready;
  db.migrate();
  db.cleanupDuplicates();
  // 索引：老库首次启动自动补建（CREATE INDEX IF NOT EXISTS 幂等）
  try {
    const idx = db.ensureIndexes();
    if (idx.length) console.log(`[server] 索引就绪：${idx.length} 个（${idx.join(', ')}）`);
  } catch (e) { console.warn('[server] 建索引失败:', e.message); }
  // 队伍库只在数据端开「详细战报」时才写，先把已入库的同盟战报重放一遍补数据（覆盖式更新，可反复跑）
  try {
    const bf = db.backfillTeamsFromBattles();
    if (bf.teams) console.log(`[server] 队伍库回填：重放 ${bf.reports} 封战报，新增 ${bf.teams} 支队伍`);
  } catch (e) { console.warn('[server] 队伍库回填失败:', e.message); }
  features.init();
  // [单机版] 库就绪后建本地账号 + 登记数据纪元确认
  try { require('./standalone_auth').postInit(db); } catch(e) { console.log('[单机] postInit err', e.message); }
  try { extras.init(); } catch (e) { console.warn('[server] 抽卡/兑换码建表失败:', e.message); }
  try { account.init(); } catch (e) { console.warn('[server] 账号体系初始化失败:', e.message); }
  // 代号+varint 编码层：建 code_dict 并加载字典缓存（必须在 db.ready 之后）
  try { heroCodec.init(); } catch (e) { console.warn('[server] 编码字典初始化失败:', e.message); }
  // 云端同步 v2：建全局水位/收据表 + 回填历史 sync_seq
  try { sync.init(); } catch (e) { console.warn('[server] 同步层初始化失败:', e.message); }
  compare.init();
  alert.init();
  // 地图归属（cmd 261/262）与郡内势力（cmd 725）：建 map_cell / region_force
  try { mapinfo.init(); } catch (e) { console.warn('[server] 地图归属表初始化失败:', e.message); }
  weekly.init();
  clientlog.init();
  command.init();
  try { v1.init(); } catch (e) { console.warn('[server] v1 基础设施初始化失败:', e.message); }
  try { commandV2.init(); } catch (e) { console.warn('[server] 实时指挥初始化失败:', e.message); }
  // 频道模式：主库建索引 + 同盟库表结构，必须在 resyncAllianceSchemas 之前
  try { channel.init(); } catch (e) { console.warn('[server] 频道体系初始化失败:', e.message); }
  // 聊天大厅：主库 chat_message（跨盟可见，登录即可发言）
  try { chat.init(); } catch (e) { console.warn('[server] 聊天大厅初始化失败:', e.message); }
  try { v1Plus.init(); } catch (e) { console.warn('[server] 增值能力初始化失败:', e.message); }
  try { const n = db.resyncAllianceSchemas(); if (n) console.log('[server] 同盟库 schema 同步:', n, '个'); } catch (e) {}
  console.log('[server] db ready');
  // 事件循环延迟心跳：重活分片后用来验证请求没有被同步任务饿死
  jobs.startLagWatch({ everyMs: 2000, warnMs: 400, log: m => console.warn(m) });
  // v1-plus：定时指令 / 模拟队列 / 赛季绑定回填
  try { v1Plus.startScheduler(); } catch (e) { console.warn('[server] 增值调度器启动失败:', e.message); }

  // ========== 告警调度器 ==========
  // 每 30 分钟跑一遍所有启用的规则；命中就写一条 alert_log
  const ALERT_INTERVAL = 30 * 60 * 1000;
  // 单个盟的规则扫描是一次同步全量计算（实测 500~600ms/盟），
  // 多个盟连着跑就会把事件循环按住好几秒 —— 逐盟让出，并把耗时打到 mark 上。
  async function runAlertCheck() {
    jobs.mark('job:alert-check');
    try {
      const ids = db.q.all('SELECT DISTINCT alliance_id AS id FROM alert_rules WHERE enabled = 1')
        .map(r => Number(r.id)).filter(Boolean);
      let n = 0;
      for (const aid of ids) {
        jobs.mark('job:alert-check aid=' + aid);
        const r = alert.checkAlliance(aid);
        n += r.triggered.length;
        await jobs.yieldLoop();
      }
      if (n) console.log(`[server] 告警引擎：本次触发 ${n} 条`);
    } catch (e) {
      console.warn('[server] 告警检查失败:', e.message);
    }
  }
  const kickAlert = () => runAlertCheck().catch(e => console.warn('[server] 告警检查异常:', e && e.message));
  setTimeout(kickAlert, 15000);   // 启动 15 秒后先跑一次
  const alertTimer = setInterval(kickAlert, ALERT_INTERVAL);
  alertTimer.unref && alertTimer.unref();

  // ========== 周报调度器 ==========
  // 每 30 分钟检查一次：到了配置的那一天 + 那个钟点，就生成周报并（可选）推送邮件
  function runWeeklyCheck() {
    jobs.mark('job:weekly-check');
    try {
      const cfg = db.q.get("SELECT value FROM site_settings WHERE key='weeklyReport'");
      if (!cfg || !cfg.value) return;
      let c;
      try { c = JSON.parse(cfg.value); } catch (e) { return; }
      if (!c || !c.enabled || !c.allianceId) return;
      const d = new Date();
      const dow = (d.getDay() + 6) % 7 + 1;      // 1=周一 … 7=周日
      const hour = Number(c.hour);
      if (dow !== (Number(c.dayOfWeek) || 1) || d.getHours() !== hour) return;
      // 同一周只跑一次
      const wk = weekly.weekKeyOf(d);
      const aid = Number(c.allianceId);
      // 必须在同盟上下文里跑：generateAndStore 内部读 battle_report_other / alliance_members /
      // alert_log 等同盟表，缺上下文会回退主库导致读空。写入 weekly_reports 也靠它落对库。
      db.allianceCtx.run({ aid }, () => {
        jobs.mark('job:weekly-generate aid=' + aid);
        const done = db.q.get('SELECT id FROM weekly_reports WHERE alliance_id = ? AND week_key = ?', aid, wk);
        if (done) return;
        const r = weekly.generateAndStore(aid, wk);
        console.log(`[server] 周报已生成：${r.data.weekKey}（同盟 ${aid}）`);
        if (c.autoSend && c.to) {
          weekly.sendReport(r.id, c.to).then(
            (o) => console.log(o.ok ? `[server] 周报已推送到 ${o.to}` : '[server] 周报推送失败：' + o.error),
            (e) => console.warn('[server] 周报推送异常：', e && e.message)
          );
        }
      });
    } catch (e) {
      console.warn('[server] 周报检查失败:', e.message);
    }
  }
  setTimeout(runWeeklyCheck, 40000);
  const weeklyTimer = setInterval(runWeeklyCheck, 30 * 60 * 1000);
  weeklyTimer.unref && weeklyTimer.unref();

  // ========== 个人库清理（免费账号）==========
  // 每个免费账号一个 user_data/<uid>.sqlite，7 天没有任何 push/pull 就删掉。
  // 每 6 小时扫一次；启动 3 分钟后先扫一遍（频繁重启也不会漏）。
  // 活跃时间由 sync.js 的 touchUserDb 记录，不依赖文件 mtime（读库不改 mtime）。
  function runUserDbGc(why) {
    try {
      const r = db.gcUserDbs();
      if (r && r.deleted && r.deleted.length) {
        console.log('[db] 个人库清理（' + (why || '定时') + '）：删除 ' + r.deleted.length +
          ' 个，保留 ' + r.kept + ' 个');
      }
    } catch (e) { console.warn('[db] 个人库清理失败:', (e && e.message) || e); }
  }
  setTimeout(() => runUserDbGc('启动'), 3 * 60 * 1000);
  const userGcTimer = setInterval(() => runUserDbGc('定时'), 6 * 60 * 60 * 1000);
  userGcTimer.unref && userGcTimer.unref();

  // ========== 增量转码调度器（异步分片，不占事件循环）==========
  // 每 6 小时把各同盟库里仍是明文 JSON 的武将/队伍列转成代号化 BLOB。
  // 旧实现整表 SELECT + 逐行 UPDATE 全部同步跑完，两万行能把事件循环堵几十秒，
  // 表现为「端口在 Listen 但 /api/health 超时」。现在按 id 游标分片，
  // 每片 120 行、片间 await setImmediate() 让出，且用锁防止定时任务重入。
  const ENCODE_INTERVAL = 6 * 60 * 60 * 1000;
  const ENCODE_BATCH = Math.max(20, Math.min(500, Number(process.env.CRM_ENCODE_BATCH) || 120));
  const ENCODE_TARGETS = db.ENCODE_TARGETS || [
    { table: 'battle_report_other', col: 'attack_hero', kind: 'battle' },
    { table: 'battle_report_other', col: 'defend_hero', kind: 'battle' },
    { table: 'player_team', col: 'heros', kind: 'team' }
  ];
  async function runIncrementalEncode() {
    jobs.mark('job:incremental-encode');
    await jobs.runExclusive('incremental-encode', async () => {
      // 转码期间暂停同盟库落盘，避免每个分片间隙都 export 一次 14MB 的库
      if (db.pausePersist) db.pausePersist();
      try {
      const aids = db.q.all('SELECT id FROM alliances WHERE id IS NOT NULL')
        .map(r => Number(r.id)).filter(Boolean);
      let encoded = 0, skipped = 0, errors = 0;
      for (const aid of aids) {
        for (const t of ENCODE_TARGETS) {
          let afterId = 0, guard = 0;
          while (guard++ < 20000) {
            jobs.mark('job:encode aid=' + aid + ' ' + t.table + '.' + t.col);
            let r;
            try {
              r = db.incrementalEncodeHeroesSlice(aid, {
                table: t.table, col: t.col, afterId, batchSize: ENCODE_BATCH
              });
            } catch (e) {
              console.warn(`[server] 增量转码失败 同盟 ${aid} ${t.table}.${t.col}:`, e.message);
              break;
            }
            encoded += r.encoded; skipped += r.skipped; errors += r.errors;
            await jobs.yieldLoop();            // 关键：每片让出事件循环
            if (r.done || r.lastId <= afterId) break;
            afterId = r.lastId;
          }
        }
      }
      if (encoded || errors) {
        console.log(`[server] 增量转码分片完成：转码 ${encoded} 列（跳过 ${skipped}，错误 ${errors}）`);
      }
      } finally {
        if (db.resumePersist) db.resumePersist();
      }
    }, msg => console.warn(msg));
  }
  const kickEncode = () => runIncrementalEncode().catch(e => console.warn('[server] 增量转码异常:', e.message));
  setTimeout(kickEncode, 5 * 60 * 1000);   // 启动 5 分钟后先跑一次
  const encodeTimer = setInterval(kickEncode, ENCODE_INTERVAL);
  encodeTimer.unref && encodeTimer.unref();

  // ========== 备份调度器 ==========
  // 每小时一份 + 每天 03:10 一份，保留 24 份小时备份 / 7 份每日备份
  let backupScheduler = null;
  try {
    backupScheduler = backup.startScheduler(db, { hourKeep: 24, dayKeep: 7 });
    // 注入整个调度器对象（不只是 status），后台要能手动触发 doHourly/doDaily
    admin.setBackupScheduler(backupScheduler);
    // 启动自检：最近一份备份能不能用
    const sc = backup.startupSelfCheck();
    console.log(`[server] 备份自检：${sc.message}`);
    // 一份备份都没有 → 立刻补一份，别等到下一个整点
    if (!backup.listBackups().length) {
      const r = backup.createBackup(db, '首次启动自动备份', 24, 7, 'hourly');
      console.log(`[server] 首次备份：${r.file}（${r.bytes} 字节）`);
    }
  } catch (e) {
    console.warn('[server] 备份调度器启动失败:', e.message);
  }

  const app = express();
  app.use(cors({ origin: true, credentials: true }));

  // ===== 安全加固（正式版）=====
  // 0) 长任务归因打点：事件循环一旦被同步代码堵住，延迟日志里能直接看到
  //    「堵在哪个请求/哪个后台任务上」。mark() 只是改一个对象引用，开销可忽略。
  app.use((req, res, next) => {
    jobs.mark('http ' + req.method + ' ' + (req.path || ''));
    res.on('finish', () => jobs.mark('(idle)'));
    next();
  });
  // 🔴 必须挂在所有路由 / 限流 / 静态托管之前：挂在路由之后时 API 已经 res.json() 响应，
  //    后续 setHeader 完全来不及，表现为「代码写了但响应里没有 HSTS」。
  // 1) 敏感文件与点文件一律 404：库文件/备份/日志/密钥哪怕哪天误挪进 web 目录也拿不走
  const SENSITIVE_RE = /\.(sqlite|sqlite3|sqlite\.gz|db|bak|log|env|pem|key|ini|sql)$/i;
  app.use((req, res, next) => {
    const p = String(req.path || '');
    if (SENSITIVE_RE.test(p) || /\/\.(?!well-known)/.test(p)) {
      return res.status(404).json({ error: 'not found' });
    }
    next();
  });
  // 2) 基础安全响应头（kbFrame 是同源 iframe，SAMEORIGIN 不影响）
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // 【2026-11-22】安卓端外壳（file:///android_asset/shell.html）用 iframe 内嵌本站功能页，
    // SAMEORIGIN 会直接拒绝。只对显式带 ?embed=android 的请求放开；不放全站，避免任意站点
    // iframe 本站做点击劫持。该模式下页面本身仍需登录，跨域 iframe 拿不到宿主的 localStorage。
    const embedAndroid = String(req.query.embed || '') === 'android';
    if (!embedAndroid) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // 走 Cloudflare 隧道时源站是 http，靠 x-forwarded-proto 判断，避免对纯 http 本地调试误下发
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    if (req.secure || /^https$/i.test(proto)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // 【应用层限流】必须在解析请求体之前
  app.use(guard.middleware);
  // v0.9.x：按账号+客户端类型 QPS 配额（数据端单独放宽）+ 旧客户端强制更新拦截
  app.use(v1.qpsMiddleware);
  app.use(release.enforce);

  // 请求体上限分档：默认 2MB，只有确实要传 base64 截图的接口才放宽到 50MB。
  // 全站 50MB 等于「任何人一次 POST 就能占住 50MB 内存」，慢速长传还能把连接吊住，是最好捏的软肋。
  // verify 钩子把原始请求体存到 req.rawBody，供需要验签的回调（如微信支付）逐字节校验
  const rawCapture = (req, res, buf) => { if (buf && buf.length) req.rawBody = buf.toString('utf8'); };
  const JSON_SMALL = express.json({ limit: '2mb', verify: rawCapture });
  const JSON_LARGE = express.json({ limit: '50mb', verify: rawCapture });
  // 允许大体积的路径（都是带 base64 图片的老接口，行为不变）
  // ⚠️ 新增任何"收 base64 图片"的接口（包括后台设置类），必须登记到这里，
  //    否则会撞上 2MB 上限、返回 413 —— 站长上传收款码失败就是这个原因。
  const LARGE_BODY_EXACT = new Set([
    '/api/platform/auth/register',   // 注册：内政截图
    '/api/platform/auth/avatar',     // 头像
    '/api/platform/auth/profile',    // 改游戏 ID / 改名：内政截图（PUT）
    '/api/platform/alliances/apply', // 入盟申请：内政截图
    '/api/platform/road/reports',    // 开路战报：截图
    '/api/platform/ocr/recognize'    // OCR：单图上限 25MB，base64 后约 33MB
  ]);
  // 后台设置类图片上传（收款码等）：允许带子路径，如 /pay-qr、/pay-qr/xxx
  const LARGE_BODY_PREFIX = [
    '/api/platform/admin/pay-qr',     // 收款二维码
    '/api/platform/gameid/claim'      // 抢注申诉：内政截图
  ];
  const needsLargeBody = (p) => {
    if (LARGE_BODY_EXACT.has(p)) return true;
    return LARGE_BODY_PREFIX.some((x) => p === x || p.startsWith(x + '/'));
  };
  app.use((req, res, next) => (needsLargeBody(req.path) ? JSON_LARGE : JSON_SMALL)(req, res, next));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // 兼容原 Java(Jackson) 的 camelCase 输出：
  // SQLite 列名是 snake_case，前端按 camelCase 读取，统一在这里做一次转换
  function camelize(value) {
    if (Array.isArray(value)) return value.map(camelize);
    if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const nk = k.includes('_') ? k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase()) : k;
        out[nk] = camelize(v);
      }
      return out;
    }
    return value;
  }
  app.use((req, res, next) => {
    const originalJson = res.json.bind(res);
    res.json = (body) => originalJson(camelize(body));
    next();
  });

  app.locals.db = db;

  // 【数据新鲜度】动态接口一律禁止缓存。
  // 这些接口之前只带 ETag、没有 Cache-Control，浏览器（以及 Cloudflare 的
  // Cache Everything 类规则）有可能复用旧响应，表现就是「网页一直是旧数据」。
  // 成员名单、战报这类数据必须每次都问后端。
  app.use((req, res, next) => {
    const p = req.path || '';
    if (p.startsWith('/api/') || p.startsWith('/game') || p.startsWith('/role')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  // 【同盟隔离】凡是路径带 /alliances/<id> 的请求（组织类接口：告警/周报/成员/指挥等），
  // 用该 id 作为同盟上下文，保证同盟表的读写都落到对应的同盟库。
  // 该中间件先于路由与 requireAuth 运行，并在其外层包裹 AsyncLocalStorage，
  // 因此路由内的 requireAuth 检测到上下文已存在时不会再用「当前账号所属同盟」覆盖它。
  const RE_ALLIANCE_ID = /\/alliances\/(\d+)(?=[\/$])/;
  app.use((req, res, next) => {
    const m = (req.path || '').match(RE_ALLIANCE_ID);
    if (m) return db.allianceCtx.run({ aid: Number(m[1]) }, () => next());
    return next();
  });

  // ========== 路由 ==========
  // 【2026-10 加固】以下挂载点全部要求登录态（Bearer token，也接受 ?token= 供 <audio>/<img> 这类
  // 无法自定义请求头的场景）。未登录一律 401，公网知道域名也读不到任何战报/阵容/行军数据。
  // 挂载级中间件而不是逐路由改，是为了以后新增子路由自动继承，不会漏。
  const auth = features.requireAuth;
  // 支付模式注入：features.js 不能直接 require pay.js（pay 依赖 features，会成环），故用解析器注入
  if (typeof features.setPayModeResolver === 'function') {
    features.setPayModeResolver(() => (pay.activeMode && pay.activeMode()) || 'manual');
  }
  app.use('/game', auth, gameRouter);
  app.use('/game/lineups', auth, lineups.router);
  app.use('/role', auth, roleRouter);
  app.use('/api/home', auth, homeRouter);
  app.use('/api/sim', auth, simRouter.router);
  app.use('/api/platform/admin', admin.router);
  app.use('/api/platform/admin/visit', auth, features.requireSiteAdmin, visit.adminRouter);
  app.use('/api/platform/music', auth, music.router);
  app.use('/api/platform/compare', compare.router);
  // search.js 内部路由是 '/search'，挂到 /api/platform 下正好是 /api/platform/search
  app.use('/api/platform', search.router);
  // trend.js / alert.js 内部路由是 '/alliances/:id/xxx'，同样挂在 /api/platform 下
  app.use('/api/platform', trend.router);
  app.use('/api/platform', alert.router);
  app.use('/api/platform', weekly.router);
  app.use('/api/platform', league.router);
  // 前端错误上报：POST 不需要登录（登录页崩了也要抓得到），
  // 查询接口在 clientlog.js 内部挂了 requireSiteAdmin
  app.use('/api/platform', clientlog.router);
  app.use('/api/platform', march.router);
  // 点地队伍匹配：上报点击坐标 → 返回该格未撤退队伍 + 战法（各端推送的公共数据层）
  app.use('/api/platform', landPush.router);
  // 地图归属 / 郡内势力（前端战场页标「敌·我·中立」用）
  app.use('/api/platform', mapinfo.router);
  // 战场执行（按时段时间范围还原战场态势 + 多盟合并 + 分享）
  app.use('/api/battlefield', auth, bfExec.router);
  // 同步 v2 挂在 features.router 之前，避免被后面的通配路由吃掉
  app.use('/api/platform/sync', sync.router);
  // v0.9.x / v1.0 新接口 + 实时指挥：先挂，避免被旧路由吃掉
  // 频道模式（取代旧联合指挥）：挂在 features.router 之前，避免被通配路由吃掉
  // 发布治理：合规与发布开关（含公开状态接口）、旧指挥禁写、频道总开关/灰度
  app.use('/api/platform', governance.router);
  app.use(governance.guardLegacy);
  app.use('/api/platform/channel', governance.guardChannel, channel.makeRouter(features.requireAuth));
  // 聊天大厅：独立入口，不受频道灰度约束（登录即可用）
  app.use('/api/platform/chat', chat.makeRouter(features.requireAuth));
  // 扫码登录（网页/PC 显示二维码，安卓扫码确认）——公开入口，内部自己校验
  app.use('/api/platform/qrlogin', require('./qrlogin').router);
  app.use('/api/platform/v1/cmd', commandV2.makeRouter(features.requireAuth));
  app.use('/api/platform/v1/plus', v1Plus.makeRouter(features.requireAuth));
  app.use('/api/platform/v1', v1routes.router);
  // 公开队伍查询（免登录 + 快照缓存）：必须在 features.router 之前，路径 /public/teams/*
  app.use('/api/platform', publicTeams.router);
  // 【2026-11-21】逻辑编辑器后端：API Key / 自动化日志 / 底层文档
  // 挂在 features.router 之前，避免被后面的通配路由吃掉
  const automationRouter = automation.makeRouter(features.requireAuth);
  app.use('/api/platform/automation', automationRouter.router);
  app.use('/api/platform/automation/ext', automationRouter.ext);
  app.use('/api/platform', features.router);
  app.use('/api/platform', extras.router);   // 抽卡记录 / 兑换码 / 悬浮窗展示项
  app.use('/api/platform', account.makeRouter(features.requireAuth)); // 账号类型 / 成员可见入口 / 同盟ID
  app.use('/api/platform', visit.router);
  app.use('/api/platform', command.router);
  app.use('/api/platform/pay', pay.router);

  // ===== 本站统一下载代理：最新版自动选包 + 16Mbps 总限速 + 白名单/频控/审计 =====
  const dlHub = downloadHub.createHub({
    dir: path.join(features.UPLOAD_DIR, 'official'),
    audit: features.audit
  });
  app.use('/api/download', dlHub.router);
  app.use('/download', dlHub.router);
  app.use('/uploads', dlHub.uploadThrottle, express.static(features.UPLOAD_DIR));

  // ===== 微信公众号接入（被动回复查询）=====
  // /wechat 由微信服务器直接回调（GET 验签 / POST 消息），必须免登录、且在静态与 SPA 兜底之前；
  // /api/platform/wechat 给网页端取绑定验证码，走正常登录态。
  const wechat = require('./wechat');
  app.use('/wechat', wechat.router);
  app.use('/api/platform/wechat', auth, wechat.apiRouter);

  // ===== 安卓端 Web 资源热更新（#94）=====
  // 【2026-11-24】四端热更默认开启：manifest / file 正常返回业务资源。
  //    只有在排障需要临时关闭时才设 CRM_HOT_UPDATE=0（例如回滚坏版本时冻结客户端）。
  const HOT_UPDATE_ENABLED = process.env.CRM_HOT_UPDATE !== '0';
  const hotUpdateOff = (res) => res.status(410).json({
    ok: false,
    disabled: true,
    error: '应用内热更新已关闭，请安装新版本安装包',
  });

  // 只发布 shell.html（v2 外壳）/ 背景图 / 本机兜底库；安卓端启动比对版本，有更新弹提醒，
  // 用户确认后下载到 App 私有目录并重载，以后安卓 UI 变化都能直接应用内更新。
  const androidAssetDir = path.resolve(__dirname, '..', '发布_20261102', '原文件',
    '安卓客户端', 'app', 'src', 'main', 'assets');
  // 【2026-11-25】查询端（独立 APK）也加载 shell.html，和新壳同名。
  // 以前共用一个清单，热更会把查询端界面覆盖成客户端界面；现在按 client 参数分流目录。
  const androidQueryAssetDir = path.resolve(__dirname, '..', '发布_20261102', '原文件',
    '安卓查询端', 'app', 'src', 'main', 'assets');
  const ANDROID_QUERY_FILES = ['shell.html'];
  // 三端热更白名单统一从 deploy/update_files.json 读取（打包脚本也读同一份）
  const UPDATE_FILES = (() => {
    try { return JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'deploy', 'update_files.json'), 'utf8')); }
    catch (e) { console.warn('[server] 热更白名单读取失败:', e.message); return {}; }
  })();
  const ANDROID_UPDATE_FILES = (UPDATE_FILES.android || []).slice();
  /** 按端分流清单：app=主端、shell=新壳、teams=队伍查询端。
   *  三端都用 shell.html 这个名字，以前共用一份清单，热更会把查询端界面覆盖成客户端界面。
   *  老客户端不带参数 → app，且 app 清单里不再含 shell.html，也就不会误覆盖别人。 */
  const ANDROID_SHELL_FILES = ['shell.html'];
  const ANDROID_APP_FILES = ANDROID_UPDATE_FILES.filter(n => n !== 'shell.html');
  function androidProfileOf(req) {
    const c = String((req.query && req.query.client) || '').toLowerCase();
    if (c === 'teams' || c === 'shell') return c;
    return 'app';
  }
  function androidFilesOf(profile) {
    if (profile === 'teams') return ANDROID_QUERY_FILES;
    if (profile === 'shell') return ANDROID_SHELL_FILES;
    return ANDROID_APP_FILES;
  }
  // 【2026-11-26】COS 直链镜像：热更文件 302 到香港桶（配置 deploy/download_mirrors.json），
  // 未配置/局域网 http/Range 续传一律回落本站直出（fallback 永远可用，发版不依赖镜像）。
  const mirror = require('./mirror');
  // 【2026-11-25】公告独立成 deploy/notice.json：改正文不用动代码、不用重启后端。
  // 版本号从 notice.version 读整数（旧逻辑算内容哈希，客户端用数字比较会解析失败，
  // 导致热更目录永远不生效）；按 mtime 缓存，改文件即时生效。
  const NOTICE_FILE = path.resolve(__dirname, '..', 'deploy', 'notice.json');
  let _noticeCache = null, _noticeMtime = 0;
  function readHotNotice() {
    try {
      const st = fs.statSync(NOTICE_FILE);
      if (!_noticeCache || st.mtimeMs !== _noticeMtime) {
        _noticeCache = JSON.parse(fs.readFileSync(NOTICE_FILE, 'utf8'));
        _noticeMtime = st.mtimeMs;
      }
    } catch (e) { _noticeCache = _noticeCache || {}; }
    return _noticeCache || {};
  }
  /* 🔴【2026-12-03】manifest 直接下发每个文件的 OSS 签名直链。
   *
   * 为什么：老客户端串行逐个请求 /api/android/update/file，每个文件都要
   * 先拿一次 302（站点走海外隧道，单程 ~1.9s）再去 OSS 取文件 —— 41 个文件
   * 光"拿 302"就白扔 80 秒，这是用户说的「热更慢的要死」。
   * 清单里带 url 后，新客户端一次 manifest 请求就拿到全部直链，直接去 OSS
   * 并发下载，省掉 41 次往返。
   *
   * TTL 1800 秒：一批 URL 要覆盖整次下载，600 秒会在慢网下「下到一半 403」。
   * 老客户端不认这个字段，仍然走 /update/file（服务端 fallback 一直保留）。
   * 签名仍然覆盖 name+sha256（见客户端验签），加 url 不影响完整性校验。
   */
  const HOT_URL_TTL = 1800;
  /* manifest 下发的直链绕过了 mirror 的 302 闸门（客户端不再经过本站），
   * 所以清单本身要有一道轻量闸门：同一 IP 每分钟最多 20 次。
   * 超了就不带 url（只给 name/sha256），客户端自动回退 /update/file 走 302 老路。
   * 正常用户一次热更只请求 1 次清单，20 次/分钟连轮询都够用。 */
  const _manHits = new Map();
  function manifestAllowed(ip) {
    const now = Date.now();
    if (_manHits.size > 5000) _manHits.clear();     // 防内存涨（极端扫描）
    let v = _manHits.get(ip);
    if (!v || v.resetAt <= now) { v = { n: 0, resetAt: now + 60000 }; _manHits.set(ip, v); }
    v.n++;
    return v.n <= 20;
  }
  function androidUpdateManifest(profile, allowUrls) {
    const crypto = require('crypto');
    const dir = profile === 'teams' ? androidQueryAssetDir : androidAssetDir;
    const list = androidFilesOf(profile);
    const files = [];
    for (const name of list) {
      const fp = path.join(dir, name);
      try {
        const buf = fs.readFileSync(fp);
        const row = { name, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
        if (allowUrls !== false) {
          try {
            const u = mirror.hotUrl('android:' + profile + ':' + name, HOT_URL_TTL);
            if (u) row.url = u;
          } catch (e) { /* 镜像没配就不带 url，客户端回退 */ }
        }
        files.push(row);
      } catch (e) { /* 缺失文件跳过 */ }
    }
    const nt = readHotNotice();
    // 单调递增整数版本，客户端内置 web-version.txt 与之同格式，可直接比大小；
    // 公告文件缺失/损坏时退回内容哈希，保证老逻辑仍可用。
    const seq = Number(nt.version);
    const version = Number.isFinite(seq) && seq > 0
      ? String(seq)
      : crypto.createHash('sha256').update(files.map(f => f.name + ':' + f.sha256).join('\n')).digest('hex').slice(0, 16);
    return { version, files };
  }
  app.get('/api/android/update/manifest', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    try {
      res.setHeader('Cache-Control', 'no-store');
      const profile = androidProfileOf(req);
      // 新壳是内部渠道包，没有公开下载入口，不推安装包（appKey=null 时 attachApp 直接跳过）
      const appKey = profile === 'teams' ? 'android-query' : (profile === 'shell' ? null : 'android');
      const nt = readHotNotice();
      const note = nt.body || nt.note || '界面与功能同步';
      const allowUrls = manifestAllowed(mirror.clientIp(req));
      const man = Object.assign({ ok: true, note, profile,
        notice: { title: nt.title || '更新公告', subtitle: nt.subtitle || '', updatedAt: nt.updatedAt || '',
          body: note, items: Array.isArray(nt.items) ? nt.items : [] } },
        release.extra('android'), androidUpdateManifest(profile, allowUrls));
      if (appKey) hotSign.attachApp(man, appKey);
      res.json(hotSign.withSig(man));
    } catch (e) { res.status(500).json({ ok: false, error: String(e && e.message || e) }); }
  });
  app.get('/api/android/update/file', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    const name = String(req.query.name || '');
    const profile = androidProfileOf(req);
    const list = androidFilesOf(profile);
    const dir = profile === 'teams' ? androidQueryAssetDir : androidAssetDir;
    if (!list.includes(name)) return res.status(400).json({ ok: false, error: '不在白名单内' });
    const sendLocal = () => {
      const fp = path.join(dir, name);
      try {
        const buf = fs.readFileSync(fp);
        /* 🔴 2026-12-10 修复「sha256 不符，已取消更新」：
           Cloudflare 会对 Content-Type: text/html 的响应自动注入
           cloudflareinsights beacon 脚本（实测 +367B），客户端下载到的字节
           与热更清单的 sha256 不一致 → 整包回滚。热更文件一律按二进制下发，
           任何内容类型都不能让 CF 改写响应体。
           APK/OSS 那侧早已用 octet-stream，这里补齐。 */
        const ct = name.endsWith('.jpg') ? 'image/jpeg' : 'application/octet-stream';
        res.setHeader('Content-Type', ct);
        res.setHeader('Content-Disposition', 'attachment');
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Cache-Control', 'no-store');
        res.send(buf);
      } catch (e) { res.status(404).json({ ok: false, error: '文件不存在' }); }
    };
    // 按体积分流：小文件本站直出（省掉一次跨境往返），大文件 302 到 OSS 分担上行。
    // 老客户端串行 41 个请求，每个文件少一次往返就少 41 × ~1.9s。
    let hotSize = 0;
    try { hotSize = fs.statSync(path.join(dir, name)).size; } catch (e) { hotSize = 0; }
    return mirror.redirectOr(req, res, 'android:' + profile + ':' + name, sendLocal, { size: hotSize });
  });

  // ========== 队伍查询客户端（Electron）资源热更新 ==========
  // 与安卓端同构：只发布 renderer/ 下 3 个静态资源，客户端下载到
  // userData/web/ 后由主进程优先加载，改界面/逻辑不必重装安装包。
  // 公开只读、白名单目录，不含任何密钥或业务数据。
  const teamRendererDir = path.resolve(__dirname, '..', 'team-client', 'renderer');
  const TEAM_CLIENT_UPDATE_FILES = (UPDATE_FILES['team-client'] || ['index.html', 'style.css', 'app.js']).slice();
  function teamClientUpdateManifest() {
    const crypto = require('crypto');
    const files = [];
    for (const name of TEAM_CLIENT_UPDATE_FILES) {
      const fp = path.join(teamRendererDir, name);
      try {
        const buf = fs.readFileSync(fp);
        files.push({ name, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
      } catch (e) { /* 缺失文件跳过 */ }
    }
    const version = crypto.createHash('sha256')
      .update(files.map(f => f.name + ':' + f.sha256).join('\n')).digest('hex').slice(0, 16);
    return { version, files };
  }
  app.get('/api/team-client/update/manifest', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(hotSign.withSig(hotSign.attachApp(Object.assign({ ok: true, note: 'v0.9 · 队伍查询客户端资源更新', appVersion: release.meta().clientVersion || '1.2.0' },
        release.extra('team-client'), teamClientUpdateManifest()), 'win-query')));
    } catch (e) { res.status(500).json({ ok: false, error: String(e && e.message || e) }); }
  });
  app.get('/api/team-client/update/file', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    const name = String(req.query.name || '');
    if (!TEAM_CLIENT_UPDATE_FILES.includes(name)) return res.status(400).json({ ok: false, error: '不在白名单内' });
    const sendLocal = () => {
      const fp = path.join(teamRendererDir, name);
      try {
        const buf = fs.readFileSync(fp);
        const ct = name.endsWith('.html') ? 'text/html; charset=utf-8'
          : name.endsWith('.css') ? 'text/css; charset=utf-8'
          : 'application/javascript; charset=utf-8';
        res.setHeader('Content-Type', ct);
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Cache-Control', 'no-store');
        res.send(buf);
      } catch (e) { res.status(404).json({ ok: false, error: '文件不存在' }); }
    };
    return mirror.redirectOr(req, res, 'team-client:' + name, sendLocal);
  });

  // Health check (JSON)
  app.get('/api/health', (req, res) => {
    res.json({ ok: true, service: 'alliance-ops-backend', time: new Date().toISOString() });
  });

  // 前端静态文件：托管与本文件同级的上一级 web/ 目录
  const webDir = path.resolve(__dirname, '..', 'web');

  // 数据端状态：多个客户端同时上报时，这里能看出谁在线、最近入库了什么
  // 注意必须注册在下面的静态托管 / fallback 之前，否则会被 catch-all 吃掉
  app.get('/api/capture/status', (req, res) => {
    let sessions = [];
    try { sessions = db.listPcapSessions(); } catch (e) { /* ignore */ }
    const online = sessions.filter(s => Number(s.idle_seconds) <= 120);
    res.json({
      ok: true,
      captureClients: wss ? [...wss.clients].filter(c => c.readyState === 1 && c.__isCapture).length : 0,
      onlineClients: online.length,
      sessions,
      last: captureState,
      scope: scopeState,
      // 战报实时证据：本进程启动以来三类战报的累计行数与最近一条入库时间
      battle: (() => {
        let rows = 0, lastAt = null;
        for (const k of ['battleReport', 'battleReportAI', 'battleReportOther']) {
          const s = captureState.byKind[k];
          if (!s) continue;
          rows += s.rows || 0;
          if (s.lastAt && (!lastAt || s.lastAt > lastAt)) lastAt = s.lastAt;
        }
        return { rows, lastAt };
      })(),
      attendance: (() => {
        try { return db.getAttendanceSummary('', '').count; } catch (e) { return 0; }
      })()
    });
  });

  // ========== 数据端远程更新 ==========
  // 为什么需要：数据端跑在测试机上，改一次解析逻辑就得「打包 → 人工拷贝 → 重启」，
  // 一轮下来半小时，字段口径根本没法快速迭代。
  // 这里把 capture-client/ 下的 .py 文件按需发布出去，数据端自己比对哈希、
  // 只下载变化的文件、原子替换后重启 —— 迭代闭环就此打通。
  //
  // 安全边界：
  //  - 只发布 capture-client/ 目录下的 .py 文件，白名单目录，不接受任意路径；
  //  - 需要管理员登录才能读清单，但**下载本身不鉴权**（数据端是匿名客户端，
  //    它不能登录）；因此只暴露 .py 源码，不含任何密钥；
  //  - 版本号 = 全部文件内容的哈希，数据端据此判断「要不要更新」。
  const captureClientDir = path.resolve(__dirname, '..', 'capture-client');
  const CAPTURE_UPDATE_FILES = (UPDATE_FILES.capture || []).slice();
  function captureUpdateManifest() {
    const crypto = require('crypto');
    const files = [];
    for (const name of CAPTURE_UPDATE_FILES) {
      const p = path.join(captureClientDir, name);
      try {
        const buf = fs.readFileSync(p);
        files.push({
          name,
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
        });
      } catch (e) { /* 文件不存在就跳过 */ }
    }
    const version = crypto.createHash('sha256')
      .update(files.map(f => f.name + ':' + f.sha256).join('\n'))
      .digest('hex').slice(0, 16);
    return { version, files, dir: captureClientDir };
  }
  app.get('/api/capture/update/manifest', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    try { res.json(hotSign.withSig(hotSign.attachApp(Object.assign({ ok: true }, release.extra('capture'), captureUpdateManifest()), 'win-capture'))); }
    catch (e) { res.status(500).json({ ok: false, error: String(e && e.message || e) }); }
  });
  app.get('/api/capture/update/file', (req, res) => {
    if (!HOT_UPDATE_ENABLED) return hotUpdateOff(res);
    // 用 query 传文件名而不是路径参数：白名单里有 ui/index.html（带斜杠），
    // 路径参数会被 Express 当成两级路由匹配不上。
    const name = String(req.query.name || '');
    if (!CAPTURE_UPDATE_FILES.includes(name)) {
      res.status(400).json({ ok: false, error: '不在白名单内' });
      return;
    }
    const sendLocal = () => {
      const p = path.join(captureClientDir, name);
      try {
        const buf = fs.readFileSync(p);
        res.setHeader('Content-Type', name.endsWith('.html')
          ? 'text/html; charset=utf-8' : 'application/octet-stream');
        res.setHeader('Content-Length', buf.length);
        res.setHeader('Cache-Control', 'no-store');
        res.send(buf);
      } catch (e) {
        res.status(404).json({ ok: false, error: '文件不存在' });
      }
    };
    return mirror.redirectOr(req, res, 'capture:' + name, sendLocal);
  });

  // PWA 相关的静态资源需要正确的 MIME 与缓存策略：
  //  - manifest 必须发 application/manifest+json，否则浏览器不认
  //  - sw.js 不能被缓存，否则改了 SW 用户永远拿不到新版
  // 【2026-11-26 提速】站点走海外隧道、每跳 RTT ~1.9s，静态资源的 ETag 协商
  //  每次都要跨洋回源。带 ?v= 版本号的资源以版本号作缓存键，设一年 immutable：
  //  浏览器 + CF 边缘都能直接命中，第二个用户连回源都省了（两跳跨洋→一跳）。
  //  HTML 入口仍协商，保证改版即时生效；无版本号的 vendor 库给 7 天缓存。
  app.use((req, res, next) => {
    try {
      res.locals.__assetVersioned = !!(req.query && Object.prototype.hasOwnProperty.call(req.query, 'v'));
    } catch (e) { res.locals.__assetVersioned = false; }
    next();
  });
  app.use(express.static(webDir, {
    setHeaders: function (res, filePath) {
      if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.endsWith('sw.js')) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Service-Worker-Allowed', '/');
      } else if (/\.html$/.test(filePath)) {
        // HTML 入口：始终协商，改版即时生效（SW 缓存让二次访问本地命中）
        res.setHeader('Cache-Control', 'no-cache');
      } else if (res.locals && res.locals.__assetVersioned) {
        // 带 ?v= 的资源：版本号即缓存键，一年不可变
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.(js|css|png|jpg|jpeg|webp|gif|svg|woff2?|ttf|mp3)$/.test(filePath)) {
        // 无版本号的 vendor 库 / 图片 / 字体：7 天缓存，避免每次跨洋协商
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }
    }
  }));
  app.get('*', (req, res) => {
    // API 路由已被上面匹配，这里 fallback 到前端 index.html
    if (req.path.startsWith('/game') || req.path.startsWith('/role') || req.path.startsWith('/api')) {
      return res.status(404).json({ error: 'not found', path: req.path });
    }
    res.sendFile(path.join(webDir, 'index.html'));
  });

  // 404
  app.use((req, res) => {
    res.status(404).json({ error: 'not found', path: req.path });
  });

  // 全局错误
  app.use((err, req, res, next) => {
    // 请求体超限：给前端一句能看懂的话，别让它当成服务端崩了
    if (err && (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE')) {
      const mb = Math.round((err.limit || 0) / 1024 / 1024);
      return res.status(413).json({
        error: `请求内容过大${mb ? `（上限 ${mb}MB）` : ''}，请压缩图片或减少一次提交的数据量`
      });
    }
    console.error('[http-error]', err);
    res.status(500).json({ error: err.message });
  });

  // ========== HTTP Server + WebSocket ==========
  const server = http.createServer(app);
  server.headersTimeout = 20000;
  server.keepAliveTimeout = 15000;
  server.maxConnections = 600;
  // 必须在 new WebSocketServer 之前挂 error 监听：ws 会把 http server 的 error
  // 转发到 wss 上，wss 没有监听时 EventEmitter 会直接抛错，后注册的监听就收不到了
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[server] 端口 ${PORT} 已被占用：请先关掉已经打开的 ALLIANCE OPS 服务窗口（start.bat / 数据端.bat 都可能已经启动了它），再重新启动。`);
    } else {
      console.error('[server] 启动失败:', (err && err.message) || err);
    }
    process.exitCode = 1;
  });

  const wss = new WebSocketServer({
    server,
    // 【2026-10 加固】WS 握手也校验登录 token（?token= 或 Authorization: Bearer），
    // 未登录一律拒接（ws 回 401）：否则知道域名就能连上来偷看战报/阵容/行军广播，
    // 甚至灌假数据。数据端同样走 token（capture-client/auth_token.py，URL 带 ?token=）。
    verifyClient: (info) => {
      const u = features.userFromUpgrade(info.req);
      if (!(u && u.status !== 'disabled')) return false;
      // /command 专用通道：额外校验 token + 同盟ID 归属
      return commandV2.verifyUpgrade(info);
    },
    // 单帧上限：正常业务（数据获取上报、实时事件）都在 1MB 量级以内，
    // 默认 100MB 是「一个人就能把内存吃光」的口子。8MB 留足余量。
    maxPayload: Math.max(1024 * 1024, Number(process.env.CRM_WS_MAX_PAYLOAD) || 8 * 1024 * 1024)
  });

  // 连接防护：单 IP 并发连接上限 + 心跳清理。
  // 页面每屏只挂 1 条 WS（realtime.js），数据端 1 条；上限给的是「本机调试 + 多标签页 + 数据端」的余量。
  const WS_MAX_PER_IP = Math.max(2, Number(process.env.CRM_WS_MAX_PER_IP) || 24);
  const wsIpCount = new Map();
  function wsIpKey(addr) {
    const ip = String(addr || '').replace(/^::ffff:/, '');
    // IPv6 按 /64 聚合：一个用户手里就有 2^64 个地址，按 /128 计数等于没限
    return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
  }
  const wsHeartbeat = setInterval(() => {
    wss.clients.forEach((c) => {
      if (c.isAlive === false) { try { c.terminate(); } catch (e) { /* ignore */ } return; }
      c.isAlive = false;
      try { c.ping(); } catch (e) { /* ignore */ }
    });
  }, 30000);
  if (wsHeartbeat.unref) wsHeartbeat.unref();
  wss.on('close', () => clearInterval(wsHeartbeat));

  wss.on('error', (err) => console.error('[ws] 服务错误:', (err && err.message) || err));

  // 数据获取实时统计：按类型记累计行数与最近入库时间。
  // 手机端/网页端靠它直接确认「战报是不是刚抓到」，不用等页面整块重绘才猜。
  const captureState = { lastKind: null, lastRows: 0, lastAt: null, byKind: {}, startedAt: new Date().toISOString() };
  // 跨盟拦截统计：已获取数据和当前同盟对不上时记一笔，前端「数据库管理器」直接显示
  const scopeState = { blocked: 0, anon: 0, lastAt: null, lastReason: '', lastDetail: '', lastKind: '' };

  admin.setLive(() => ({
    captureClients: [...wss.clients].filter(c => c.readyState === 1 && c.__isCapture).length,
    webClients: [...wss.clients].filter(c => c.readyState === 1 && !c.__isCapture).length,
    lastKind: captureState.lastKind, lastRows: captureState.lastRows, lastAt: captureState.lastAt
  }));

  v1routes.setOnlineProvider(() => {
    const m = Object.create(null);
    wss.clients.forEach(c => {
      if (c.readyState !== 1 || !c.__allianceId) return;
      const k = Number(c.__allianceId);
      m[k] = (m[k] || 0) + 1;
    });
    return m;
  });

  // 频道在场名单：以实时订阅该频道的 WS 连接为准（跨盟连接同样计入）
  channel.setOnlineProvider((aid, channelId, channelNo) => {
    const ids = [];
    wss.clients.forEach(c => {
      if (c.readyState !== 1 || !c.__channelSubs) return;
      const s = c.__channelSubs;
      if (!s.has(Number(channelId)) && !(channelNo && s.has(String(channelNo)))) return;
      if (c.__userId) ids.push(Number(c.__userId));
    });
    return ids;
  });

  // 聊天大厅在线人数：按订阅了 chat 的连接去重统计（同一账号多标签只算一个人）
  chat.setOnlineProvider(() => {
    const uids = new Set();
    wss.clients.forEach(c => {
      if (c.readyState !== 1 || !c.__chatOn) return;
      if (c.__userId) uids.add(Number(c.__userId));
    });
    return { count: uids.size, uids: [...uids] };
  });

  features.setBroadcast((msg) => {
    const text = JSON.stringify(msg);
    wss.clients.forEach(c => { if (c.readyState === 1 && !c.__isCapture) { try { c.send(text); } catch (e) {} } });
  });

  // 数据端入库成功后实时转发给网页端（多个数据端重复的数据已在入库时去重）
  function broadcastCapture(msg) {
    const text = JSON.stringify(msg);
    wss.clients.forEach(c => { if (c.readyState === 1 && !c.__isCapture) { try { c.send(text); } catch (e) {} } });
  }

  // 站内事件总线 → WebSocket 广播
  // 告警触发、周报生成、用户权限变更这类「用户该知道的事」走这里，
  // 网页端收到后弹提示 + 局部刷新，不用盯着页面等。
  //
  // 【同盟隔离】事件带 allianceId 时，只推给该同盟的连接（联合指挥等敏感内容）。
  // 判定依据是握手时解析出的用户所属同盟 —— 分盟成员向上盟发指令也算同盟。
  bus.subscribe((evt) => {
    try {
      // 【频道模式】频道事件按「连接订阅集合」定向推送，不按同盟广播（支持跨盟频道）；
      // 数据端只收置顶/标红/紧急指令，避免全量消息流灌到悬浮窗。
      if (evt && String(evt.type || '').startsWith('channel.')) {
        const ctext = JSON.stringify(evt);
        wss.clients.forEach(c => {
          if (c.readyState !== 1) return;
          let ok = false;
          try { ok = channel.shouldDeliver(c, evt); } catch (e) { return; }
          if (ok === true) { try { c.send(ctext); } catch (e) { /* ignore */ } }
        });
        return;
      }
      // 【聊天大厅】按订阅投递：chat.msg/chat.presence 给所有订阅者，
      // chat.mention 只给被 @ 的账号（实时红点 + 系统通知的来源）
      if (evt && String(evt.type || '').startsWith('chat.')) {
        const xtext = JSON.stringify(evt);
        wss.clients.forEach(c => {
          if (c.readyState !== 1) return;
          let ok = false;
          try { ok = chat.shouldDeliver(c, evt); } catch (e) { return; }
          if (ok === true) { try { c.send(xtext); } catch (e) { /* ignore */ } }
        });
        return;
      }
      // 【实时指挥】用户退盟 / 被拉黑：主动断开其指挥 WS，不等下一次接口鉴权
      if (evt && evt.type === 'alliance.member.kick') {
        const uid = Number(evt.userId) || 0;
        const kickAid = Number(evt.allianceId) || 0;
        if (uid) wss.clients.forEach(c => {
          if (!c.__isCommand || Number(c.__userId) !== uid) return;
          if (kickAid && Number(c.__commandAid) !== kickAid) return;
          try { c.close(4003, 'alliance membership revoked'); } catch (e) { /* ignore */ }
        });
        return;
      }
      const text = JSON.stringify(evt);
      const only = evt && evt.allianceId ? Number(evt.allianceId) : 0;
      // 【2026-11-28 数据隔离】无盟个人账号的定向事件（如本人抓的行军实时推送）：
      // 只发给「上报者本人」的连接，避免个人数据广播给所有在线用户
      const onlyUser = (!only && evt && evt.userId) ? Number(evt.userId) : 0;
      // 🔴 「前往坐标」要送到数据端：它在设备上执行「打开地图 → 放大镜 → 填 X/Y → 跳转」。
      //    但绝对不能只按同盟广播 —— 同盟里每个成员都可能跑着自己的数据端，
      //    全盟一起跳到同一个坐标是灾难。
      //    所以这里按 gameName 精确投递：只有「点了前往的那个玩家」的数据端会收到。
      //    数据端在 hello 里报自己的 gameName。
      // 【#78】两类事件要送到数据端：
      //   command.goto —— 定向到「点了前往的那个玩家」的数据端（按 gameName 精确投递）；
      //   command.order / command.order.deleted —— 指挥指令，全盟数据端都要收
      //     （游戏侧悬浮窗直接显示，集火/驻守/预备进攻），按同盟投递即可。
      const isGoto = !!(evt && evt.type === 'command.goto');
      const isOrder = !!(evt && (evt.type === 'command.order' || evt.type === 'command.order.deleted'));
      const toCapture = isGoto || isOrder || !!(evt && evt.toAllClients);
      const targetGame = isGoto ? String(evt.gameName || '').trim() : '';
      wss.clients.forEach(c => {
        if (c.readyState !== 1) return;
        if (c.__isCapture && !toCapture) return;
        if (isGoto) {
          // 定向：数据端上报的角色名必须和目标一致
          if (!targetGame) return;                       // 没有目标信息，宁可不发
          if (String(c.__gameName || '').trim() !== targetGame) return;
          // 数据端上报的同盟也要对得上（防止同名玩家跨盟）
          if (only && Number(c.__allianceId || 0) !== only) return;
          try { c.send(text); } catch (e) { /* ignore */ }
          return;
        }
        if (only) {
          const ua = c.__allianceId || 0;
          // 站长（无所属同盟）不收同盟定向消息
          if (ua !== only) return;
        } else if (onlyUser) {
          if (Number(c.__userId || 0) !== onlyUser) return;
        }
        try { c.send(text); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
  });

  wss.on('connection', (ws, req) => {
    // 【同盟隔离】握手时已校验 token，这里把用户所属同盟记到连接上，
    // 供 bus 定向推送（只把同盟事件发给该盟的连接）使用。
    try {
      const u = features.userFromUpgrade(req);
      if (u) {
        ws.__userId = u.id;
        ws.__allianceId = Number(u.alliance_id) || 0;
        ws.__gameName = u.game_name || u.nickname || '';
      }
    } catch (e) { /* ignore */ }
    // 【实时指挥】专用 WS 通道：握手已校验 token + 同盟ID 归属
    if (commandV2.isCommandUpgrade(req)) {
      ws.__isCommand = true;
      const aid = Number(req.__commandAid) || Number(ws.__allianceId) || 0;
      ws.__commandAid = aid;
      ws.__allianceId = aid;
    }
    // 【频道模式】/channel 通道只校验登录（允许跨盟订阅），订阅集合由客户端显式声明
    if (channel.isChannelUpgrade(req)) {
      channel.initWs(ws);
      ws.__isCommand = false;
    }
    // 单 IP 连接数闸门：超过就立刻关，别让「开一万条空连接」把内存吃光
    const ipk = wsIpKey(req.socket.remoteAddress);
    const live = wsIpCount.get(ipk) || 0;
    if (live >= WS_MAX_PER_IP) {
      try { ws.close(1013, 'too many connections'); } catch (e) { /* ignore */ }
      return;
    }
    wsIpCount.set(ipk, live + 1);
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('close', () => {
      const n = (wsIpCount.get(ipk) || 1) - 1;
      if (n <= 0) wsIpCount.delete(ipk); else wsIpCount.set(ipk, n);
    });
    // 连接地址只当临时名：数据端每次重连端口都在变，直接按它记账的话，
    // 后台「客户端 ID」就成了一串 ::ffff:127.0.0.1:59725 这种谁也不认得的字符。
    // 数据端在 hello 与每条上报里都带了自己的 client_id（config.json 里的数据获取 ID），收到后改用它。
    const socketId = (req.socket.remoteAddress || '') + ':' + (req.socket.remotePort || '');
    let clientId = socketId;
    console.log('[ws] client connected:', socketId);

    const rememberSession = () => {
      // 还没收到数据端自己的 client_id 时不要记账，否则后台会冒出一串 socket 地址当客户端 ID
      if (!ws.__isCapture || clientId === socketId) return;
      try { db.upsertPcapSession(clientId); } catch (e) { /* ignore */ }
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (err) {
        ws.send(JSON.stringify({ type: 'error', msg: 'invalid json' }));
        return;
      }

      if (typeof msg.clientId === 'string' && msg.clientId.trim()) {
        clientId = msg.clientId.trim();
        ws.__isCapture = true;
      }
      if (msg.type === 'hello') {
        ws.__isCapture = true;
        // 【2026-12-04】新客户端在 hello 里带 vc（versionCode）。老客户端只有
        // version:"1.0"（协议版本，不是 APK 版本）→ vc=0，一并按 legacy 处理。
        const _vc = Number(msg.vc || msg.versionCode || msg.appVc || 0) || 0;
        ws.__vc = _vc;
        ws.__legacy = !(_vc >= MIN_CLIENT_VC);
        if (ws.__legacy) {
          try { ws.send(JSON.stringify(forceUpdateMsg())); } catch (e) { /* ignore */ }
          console.log(`[ws] legacy 客户端（vc=${_vc}，需 >= ${MIN_CLIENT_VC}）：只放行热更与心跳`);
        }
      }
      // 【2026-12-04 强制升级】legacy 连接（vc < MIN_CLIENT_VC 或没报 vc）只留心跳，
      // 其余上报一律拒收 —— 这批客户端还读着旧本地库，数据结构和新库对不上。
      // 只拦「明确报过 hello 且被判 legacy」的连接；还没 hello 的首帧放行。
      // 必须放在 channel/chat 分发之前：那两个通道也会往库里写东西。
      if (!PUBLIC_KINDS.has(String(msg.type || '')) && ws.__legacy === true) {
        scopeState.blocked += 1;
        scopeState.lastAt = new Date().toISOString();
        scopeState.lastReason = 'client-too-old';
        scopeState.lastDetail = 'vc=' + (ws.__vc || 0) + ' 需 >= ' + MIN_CLIENT_VC;
        scopeState.lastKind = String(msg.type || '');
        console.log(`[ws] 拒收旧客户端上报 ${msg.type}（client=${clientId} vc=${ws.__vc || 0}）`);
        try {
          ws.send(JSON.stringify(Object.assign(forceUpdateMsg(), {
            kind: String(msg.type || ''), rows: 0, rejected: 'client-too-old',
          })));
        } catch (e) { /* 连接已断 */ }
        return;
      }
      // 【频道模式】订阅/退订帧在这里直接处理，不进入数据获取上报的入库流程
      try { if (channel.handleWsFrame(ws, msg)) return; } catch (e) { /* ignore */ }
      // 【聊天大厅】chat.subscribe / chat.unsubscribe / chat.ping
      try { if (chat.handleWsFrame(ws, msg)) return; } catch (e) { /* ignore */ }
      // 数据端在 hello 里报自己的同盟 ID —— 「前往坐标」只发给本盟的数据端。
      // 【2026-11-28 账号隔离】已登录时一律以「账号所属同盟」为准，报文里报的 ID 不采信：
      // 否则随便填个 allianceId 就能把整批数据写进别人的同盟库（团/合并盟由 db 的
      // rootAidOf 自己路由，这里丢掉它不会影响正常使用）。
      if (msg.type === 'hello' && msg.allianceId && !Number(ws.__userId)) {
        ws.__allianceId = Number(msg.allianceId) || 0;
      }
      // 数据端还报自己的游戏角色名 —— 「前往坐标」靠它精确定位到「谁的那台设备」。
      // （数据端用的 token 可能是共享账号，角色名比 token 里的更准）
      if (msg.type === 'hello' && typeof msg.gameName === 'string' && msg.gameName.trim()) {
        ws.__gameName = msg.gameName.trim();
      }

      // 【2026-11-28 账号隔离铁律】未登录一律不收抓取数据。
      // 安卓端没登录时只落本机、根本不会连上来；这里再兜一道，防止老版本 APK
      // 或手工脚本不带 token 连上来，把「不知道是谁抓的」数据写进库 ——
      // 这种行 owner_uid 为空，谁都认领不到，正是数据乱串的源头。
      // 【2026-11-28 匿名身份】新版数据端未登录时带 anon- 前缀的稳定随机 token
      // （只用于日志归属，服务端永远查不到账号），审计里能认出是哪台设备在反复尝试。
      /* PUBLIC_KINDS 定义在文件顶部（强制升级闸门要在频道/聊天分发之前用它） */
      if (!Number(ws.__userId) && !PUBLIC_KINDS.has(String(msg.type || ''))) {
        const _upTok = String(features.tokenFromUpgrade(req) || '');
        const _anonMark = _upTok.startsWith('anon-') ? ` anon=${_upTok}` : '';
        scopeState.anon += 1;
        scopeState.lastAt = new Date().toISOString();
        scopeState.lastReason = 'anonymous';
        scopeState.lastDetail = '未登录站点的连接尝试上报抓取数据' + _anonMark;
        scopeState.lastKind = String(msg.type || '');
        console.log(`[ws] 拦截未登录上报 ${msg.type}（client=${clientId}${_anonMark}）`);
        ws.send(JSON.stringify({
          type: 'ack', msg: 'skipped', kind: String(msg.type || ''), rows: 0,
          rejected: 'anonymous', anonToken: _upTok.startsWith('anon-') ? _upTok : undefined,
          detail: '未登录站点：抓取数据只存本机，不上传服务器。请先登录账号再启动数据获取。'
        }));
        return;
      }

      // 【2026-11-28 数据纪元闸门】服务端库重置后，没完成本次客户端清理确认的
      // 连接一律拒收 —— 旧客户端揣着清库前的旧数据（含串库混合名单）来传，
      // 会把新空库重新污染。确认动作：客户端热更到最新 → 联网打开一次 →
      // 本机清理后自动调 /sync/epoch-ack 登记确认。
      if (!PUBLIC_KINDS.has(String(msg.type || '')) && !db.isEpochAcked(ws.__userId)) {
        scopeState.blocked += 1;
        scopeState.lastAt = new Date().toISOString();
        scopeState.lastReason = 'epoch';
        scopeState.lastDetail = '客户端未完成数据纪元清理确认';
        scopeState.lastKind = String(msg.type || '');
        console.log(`[ws] 拦截未确认纪元的上报 ${msg.type}（client=${clientId} uid=${ws.__userId}）`);
        ws.send(JSON.stringify({
          type: 'ack', msg: 'skipped', kind: String(msg.type || ''), rows: 0,
          rejected: 'epoch', needEpoch: db.DATA_EPOCH,
          detail: '客户端未完成数据清理确认：请更新到最新热更版本，联网打开客户端一次（自动清理本机数据并登记），再重新开始数据获取。'
        }));
        return;
      }

      try {
        // 【跨盟隔离】已获取数据必须属于当前选中的同盟库（含合并家族），否则不入库。
        // 【2026-12-03 闸门按类型拆开】每种数据一整套独立判据，见 data_gate.js。
        // 关键修复：teamUser 过去除了名单判据，还要过一遍通用 check()，而 check() 读的是
        // 「这台设备**上一次**抓到的盟名」ws.__capUnion —— 设备只要点开过别盟某个人的
        // 主公簿，__capUnion 就变成别盟名，之后推上来的整批本盟名单会被判
        // alliance-mismatch 整批拒掉，用户看到的就是「同盟名单获取不到」。
        // 现在 teamUser / player / 战报各走各的策略，通用 claim 只兜没有专用策略的类型。
        const verdict = dataGate.check({ type: msg.type, msg, ws, aid: Number(ws.__allianceId) || 0 });
        // 【2026-11-28 纪元护栏】清库重置前的旧成员快照一律拒收：数据端解码缓冲里
        // 压着清库前的多盟混合名单（实测 7 帧最大 732 人 @11-27），完成纪元确认后
        // 会整批重传 —— 纪元闸门只拦「未确认」的客户端，拦不住确认后的旧数据重传。
        // 按快照日期再判一道：早于纪元生效日（db.DATA_EPOCH_DAY）直接拒。
        const staleRoster = (msg.type === 'teamUser')
          ? (String(msg.snapDate || (asList(msg.data)[0] && asList(msg.data)[0].snapDate) || '')
             .slice(0, 10) < db.DATA_EPOCH_DAY)
          : false;
        // 【2026-11-28 闸门审计】每次名单/战报判定都落 gate_log：哪台设备、哪个账号、
        // 多少人、多少分组、判定结果 —— 掐源头用的，不再事后猜。
        // 【2026-12-03 晚】战报也纳入：用户反馈「战报抓不到了」，但战报被拒时原先一行
        // 记录都不留（gate_log 只记 teamUser），事后完全没法查是没抓到还是被拦了。
        const _pol = dataGate.POLICY[String(msg.type || '')];
        const _gateKind = (msg.type === 'teamUser' || (_pol && _pol.ev === dataGate.EV.BATTLE))
          ? String(msg.type || '') : '';
        if (_gateKind) {
          const _rows = asList(msg.data);
          const _gs = new Set();
          if (msg.type === 'teamUser') {
            for (const _it of _rows) {
              const _g = String((_it && (_it.groupName || _it.group || _it.group_name)) || '').trim();
              if (_g) _gs.add(_g);
            }
          }
          const _badAll = verdict.reject ? verdict
            : (staleRoster ? { reject: true, reason: 'roster-stale' } : null);
          db.logGate({
            clientId, uid: ws.__userId, aid: ws.__allianceId, kind: _gateKind,
            unionId: msg.unionId != null ? msg.unionId : msg.union_id,
            members: _rows.length, groups: _gs.size,
            decision: _badAll ? 'reject' : 'accept',
            reason: (_badAll && _badAll.reason) || '',
            detail: (_badAll && _badAll.detail) || '',
          });
        }
        const bad = verdict.reject ? verdict
          : (staleRoster ? { reject: true, reason: 'roster-stale',
              detail: '纪元重置前的旧成员快照（' + String(msg.snapDate || '').slice(0, 10) + '），拒收' } : null);
        if (bad) {
          scopeState.blocked += 1;
          scopeState.lastAt = new Date().toISOString();
          scopeState.lastReason = bad.reason || 'alliance-mismatch';
          scopeState.lastDetail = bad.detail || '';
          scopeState.lastKind = String(msg.type || '');
          /* 【2026-12-01】被拒数据端会立刻重推（同一批 423 人名单每秒好几次），
           * 每来一次就写一行日志 + 向所有连接广播，日志文件已达 86MB、广播把主线程占满。
           * 日志与广播按「设备+类型+原因」60 秒节流；ack 每次都回（客户端要靠它停手）。 */
          const _gk = String(clientId || '') + '|' + String(msg.type || '') + '|' + String(bad.reason || '');
          const _gnow = Date.now();
          const _gprev = GATE_LOG.get(_gk);
          if (!_gprev || _gnow - _gprev >= 60000) {
            if (GATE_LOG.size > 500) GATE_LOG.clear();
            GATE_LOG.set(_gk, _gnow);
            console.log(`[ws] 拦截跨盟数据 ${msg.type}: ${bad.detail || bad.reason}`);
            broadcastCapture({ type: 'capture', kind: String(msg.type || ''), rows: 0, rejected: bad.reason, detail: bad.detail || '' });
          }
          ws.send(JSON.stringify({
            type: 'ack', msg: 'skipped', kind: String(msg.type || ''), rows: 0,
            rejected: bad.reason || 'alliance-mismatch', detail: bad.detail || ''
          }));
          return;
        }
      } catch (e) { /* 校验本身出错不能挡住正常入库 */ }

      try {
        // 【同盟隔离】数据端以登录账号身份连入，用其所属同盟作为上下文，
        // 保证战报/玩家/成员等落入正确的同盟库（而非主库或别的同盟）。
        const result = db.allianceCtx.run(
          { aid: ws.__allianceId || 0, uid: Number(ws.__userId) || 0 },
          () => handleWsMessage(msg, clientId, ws)
        );
        rememberSession();
        if (result.rows > 0) {
          captureState.lastKind = result.kind;
          captureState.lastRows = result.rows;
          captureState.lastAt = new Date().toISOString();
          const k = String(result.kind || 'unknown');
          const st = captureState.byKind[k] || (captureState.byKind[k] = { rows: 0, lastAt: null });
          st.rows += result.rows;
          st.lastAt = captureState.lastAt;
        }
        if (msg.type === 'player' || msg.type === 'teamUser' || msg.type === 'battleReport'
            || msg.type === 'battleReportAI' || msg.type === 'battleReportOther'
            || msg.type === 'allianceInfo' || msg.type === 'unionInfo'
            || msg.type === 'leaderboard' || msg.type === 'baowu' || msg.type === 'attendance') {
          broadcastCapture({ type: 'capture', kind: result.kind, rows: result.rows });
        }
        ws.send(JSON.stringify({
          type: 'ack',
          msg: 'ok',
          kind: result.kind,
          rows: result.rows
        }));
      } catch (err) {
        console.error('[ws] handle error:', err);
        ws.send(JSON.stringify({ type: 'error', msg: err.message }));
      }
    });

    ws.on('close', () => {
      console.log('[ws] client closed:', clientId);
      rememberSession();
    });

    ws.on('error', (err) => {
      console.error('[ws] error:', clientId, err.message);
    });
  });

  function localDateString() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function asList(data) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') return [data];
    return [];
  }

  // 【2026-11-22】pcap_stats 是数据端的高频心跳（实测峰值每秒 9 次）。原来每次都写一行
  // 很长的日志、并且每次都写一次 pcap_session；而写库会触发 db.export() 把 8MB 主库整个
  // 序列化后同步落盘 —— 数据获取一活跃，事件循环就被堵住十几秒（/api/health 直接超时）。
  // 现在：日志内容无变化就 5 秒才打一条，写库 5 秒最多一次。统计口径完全不变。
  const PcapLog = { lastAt: 0, lastSig: '', dbAt: 0 };
  function handleWsMessage(msg, clientId, ws) {
    const type = msg.type;
    jobs.mark('ws ' + (type || '?') + ' client=' + (msg.clientId || clientId || '-'));
    if (!type) throw new Error('type required');

    switch (type) {
      case 'hello':
        console.log('[ws] hello:', msg.clientId || clientId, msg.version || '');
        return { kind: 'hello', rows: 0 };

      case 'heartbeat':
        return { kind: 'heartbeat', rows: 0 };

      case 'frameProbe': {
        // 数据端上报「未知命令的原始帧样本」：
        // 成员名单命令号一直对不上（历史 103 从未出现）时，用它反查真实命令号与帧结构。
        const items = Array.isArray(msg.items) ? msg.items : [];
        let n = 0;
        for (const it of items) {
          if (!it || typeof it !== 'object') continue;
          try {
            db.insertFrameProbe(clientId, it.cmd, it.size, it.payloadLen, it.sample);
            n += 1;
          } catch (e) { /* ignore */ }
        }
        if (n) console.log(`[ws] frameProbe: 收到 ${n} 个未知命令帧样本（${items.map(i => i.cmd).join(',')}）`);
        return { kind: 'frameProbe', rows: n };
      }

      case 'pcap_stats': {
        const d = msg.data || {};
        const cmds = d.cmds && typeof d.cmds === 'object'
          ? Object.entries(d.cmds).map(([k, v]) => `${k}x${v}`).join(' ')
          : '';
        // 客户端自报的成员名单（cmd 103）解析诊断，一眼看出「没收到帧」还是「收到但解析不出来」
        const tu = d.teamUser && typeof d.teamUser === 'object' ? d.teamUser : null;
        let tuStat = '';
        if (tu) {
          const parts = [];
          if (tu.frame) parts.push('收到' + tu.frame + '帧');
          if (tu.rows) parts.push('解析' + tu.rows + '行');
          if (tu.skipped) parts.push('丢弃' + tu.skipped + '行');
          if (tu.lastRows) parts.push('最新' + tu.lastRows + '人@' + (tu.lastSnap || tu.lastAt || ''));
          if (tu.detectedCmd) parts.push('识别命令号' + tu.detectedCmd);
          if (tu.lastError) parts.push('错误：' + tu.lastError);
          if (tu.dump) parts.push('原始帧已落盘');
          tuStat = parts.join(' · ') || '未收到 103';
        }
        // 丢帧统计：成员大帧（cmd 103 全盟几百人）最容易在 TCP 丢段时被丢掉。
        // dropped/resyncs 大 → 说明帧到了网卡但没切出来（重组器问题）；
        // 两个都是 0 且 cmds 里没有 103 → 说明游戏压根没下发这一帧。
        const dropStat = (d.dropped || d.staleResyncs || d.pshFrames)
          ? ` | 丢帧${d.dropped || 0} 复位${d.staleResyncs || 0} 流${d.flows || 0} PSH帧${d.pshFrames || 0}`
            + (d.pshResync ? ` PSH重对齐${d.pshResync}` : "")
          : '';
        const pcapMain = `[ws] pcap_stats: packets=${d.packetCount || 0} frames=${d.frames || 0} bytes=${d.bytesCount || 0}${cmds ? ' cmds=' + cmds : ''}${tuStat ? ' | 成员名单: ' + tuStat : ''}${dropStat}`;
        // 未知命令帧采样统计：解析器不认识的帧采了哪些命令号、几份样本
        const pb = d.probe && typeof d.probe === 'object' ? d.probe : null;
        let pbStat = '';
        if (pb) {
          const cs = pb.cmds && typeof pb.cmds === 'object'
            ? Object.entries(pb.cmds).map(([k, v]) => `${k}x${v}`).join(' ') : '';
          pbStat = ` | 未知帧采样: 已见${pb.seen || 0} 采${pb.sampled || 0}${cs ? ' (' + cs + ')' : ''}`;
        }
        // 日志节流：内容没变就 5 秒才打一条；有变化立即打（关键诊断信息不会迟到）
        const pcapSig = pcapMain + (pbStat || '');
        const pcapNow = Date.now();
        if (pcapSig !== PcapLog.lastSig || pcapNow - PcapLog.lastAt >= 5000) {
          PcapLog.lastSig = pcapSig;
          PcapLog.lastAt = pcapNow;
          console.log(pcapMain + (pbStat || ''));
        }
        // 顺带把指令统计记到客户端会话上：成员名单不刷新时要靠它判断
        // 客户端到底有没有收到 cmd 103（不是所有数据都走同一条下发通道）
        // 写库同样节流：这条记录只是「最近一次上报摘要」，5 秒粒度足够诊断，
        // 但每次写都会引发一次 8MB 全库落盘，不能再每次都写。
        if ((cmds || tuStat) && pcapNow - PcapLog.dbAt >= 5000) {
          PcapLog.dbAt = pcapNow;
          try { db.upsertPcapSession(clientId, cmds, tuStat); } catch (e) { /* ignore */ }
        }
        return { kind: 'pcap_stats', rows: 0 };
      }

      case 'player': {
        const d = msg.data || msg;
        // 【2026-11-28 账号隔离】主公簿 = 个人数据，按「抓取账号」单独存一份：
        // 上传者身份只认 WS 握手校验出来的 ws.__userId，不认报文里自称的 uid。
        const ownerUid = Number((ws && ws.__userId) || 0);
        db.insertPlayerInfo(d, { ownerUid });
        // 个人主页（主公簿）= 绑定同盟的验证凭据：记一份「区服 + 角色 + 同盟」到发起上报的账号名下。
        // 连同「这次抓的是哪个游戏同盟」（数据端声明）与设备号一起记，方便事后判定归属。
        try {
          if (ws && ws.__userId) features.recordProfileCapturePending(ws.__userId, d, {
            unionId: msg.unionId != null ? msg.unionId : (msg.union_id != null ? msg.union_id : d.unionId),
            clientId: clientId
          });
        } catch (e) { /* 记录失败不影响入库 */ }
        console.log('[ws] player:', d.roleName || '-');
        return { kind: 'player', rows: 1 };
      }

      case 'teamUser': {
        const list = asList(msg.data).map(item => ({
          ...item,
          name: item.name || item.roleName || null
        }));
        const snapDate = msg.snapDate || (list[0] && list[0].snapDate) || localDateString();
        /* 【2026-12-01 雪崩熔断】数据端在「服务端没及时 ack」时会反复重推同一批快照。
         * 实测日志里同一个 12:16 快照每秒重推十几次，每次都要 DELETE+INSERT 357 行、
         * 并触发 139MB 盟库的 export+落盘 —— 越推越慢、越慢越推，最后事件循环被占满，
         * HTTP 全部超时（外部表现就是「网站打不开、手机端卡死」）。
         * 这里加内容级幂等：同一设备 60 秒内内容完全相同的快照直接丢弃；
         * 内容不同但 1 秒内连发也只认第一份（真实增量不会这么快）。 */
        let sigSum = 0;
        for (const r of list) {
          sigSum += (Number(r && r.power) || 0)
            + (Number(r && r.wu) || 0) * 7
            + (Number(r && r.contributeWeek) || 0) * 13
            + (Number(r && r.roleId) || 0) % 97;
        }
        /* 【2026-12-04】内容签名必须**不含时间戳**。
         * 旧版 `tuSig = snapDate + '#' + 人数 + '#' + 数量和`：数据端每次重推都会带一个新
         * snapDate，于是「同一份名单」每次都算成新内容 → 建一个新快照。
         * 实测 2 小时里堆出 6 份快照（187/294/55/336 人），页面在这些数字之间来回跳，
         * 看起来就是「名单抓不到 / 人数乱」。现在只比内容：
         *   内容一模一样 → 直接丢弃，**沿用上一份快照**（下一次真正变化的上报才会新建）。
         */
        const contentSig = list.length + '#' + sigSum;
        const tuKey = String(clientId || '');
        const nowMs = Date.now();
        const prevTu = TU_GUARD.get(tuKey);
        if (prevTu && prevTu.content === contentSig && nowMs - prevTu.at < 1800000) {
          return { kind: 'teamUser', rows: 0, dup: true, sameContent: true };
        }
        if (TU_GUARD.size > 800) TU_GUARD.clear();
        TU_GUARD.set(tuKey, { sig: snapDate + '#' + contentSig, content: contentSig, at: nowMs });
        /* 【2026-12-04 写入合并】同一设备 4 秒内连续推来的名单只写最后一份。
         * 客户端分页抓取时人数一页页涨（实测 191→380 共十几帧），旧逻辑每帧都
         * DELETE+INSERT 全量 + carryOverTeamUserFields，09:15 把事件循环压到
         * 延迟 238 秒，HTTP/悬浮窗请求全部超时。合并后一页只落一次库。 */
        const doWrite = () => {
          try {
            const n = db.insertTeamUsers(snapDate, list);
            if (n > 0) db.insertTeamUserDay(list, snapDate);
            console.log(`[ws] teamUser: ${snapDate}, ${n} rows`);
          } catch (e) {
            console.log('[ws] teamUser 写入失败：' + ((e && e.message) || e));
          }
        };
        const pend = TU_PENDING.get(tuKey);
        if (pend && pend.timer) clearTimeout(pend.timer);
        const timer = setTimeout(() => {
          TU_PENDING.delete(tuKey);
          doWrite();
        }, TU_MERGE_MS);
        if (timer.unref) timer.unref();
        TU_PENDING.set(tuKey, { snapDate, at: nowMs, timer });
        return { kind: 'teamUser', rows: list.length, deferred: true };
      }

      case 'allianceInfo':
      case 'unionInfo': {
        // cmd 100 下发的同盟对象（字段名是明文 key）。
        // 它带的是游戏自己认的 total_member —— 和成员表里抓到的行数不是一回事，
        // 页面拿它做「游戏内 378 / 已采集 370」的对照。
        /* 【2026-12-04 撞号治本】cmd100 的帧有时不带区服字段（老数据端/精简帧），
         * 入库后这行 zone_key 就是 ''，而 union_id 跨服撞号（1007 = X108 天上人间 /
         * X6172 建宁中兴 / S3597 怀八荒），之后任何按 union_id 取概况的地方都可能贴错盟。
         * 这里用设备在 claim 里声明过的区服补上（alliance_scope 已写入 ws.__capZone）。
         * 用副本，别改 msg.data —— 下游 /data_gate 与审计还要读原始字段。 */
        const info = Object.assign({}, msg.data || msg);
        if (ws.__capZone && !info.serviceId && !info.service_id && !info.serverName && !info.server_name) {
          if (ws.__capZone.serviceId) info.serviceId = ws.__capZone.serviceId;
          if (ws.__capZone.serverName) info.serverName = ws.__capZone.serverName;
        }
        const n = db.upsertGameUnionInfo(info);
        // 网站同盟 = 游戏同盟：按游戏自己的 union_id 认盟/建盟，名称跟随游戏改名。
        // 游戏里可以不在盟，但账号归属一律走内政截图 + 管理人工审核（features.js）。
        try {
          // 【2026-11-29 同盟劫持闸门】把上报账号传进去：改站内盟名/补 union_id 只允许
          // 「绑在该盟的成员设备」触发（X108 的倾丨天上人间与 X6172 的漢丨建宁中兴
          // 撞 union_id=1007，路人设备的 cmd100 曾把盟名全天来回翻转）。
          const bound = features.bindGameUnionToAlliance(info, null, { actorUid: Number(ws && ws.__userId) || 0 });
          if (bound && bound.created) {
            console.log(`[ws] 已按游戏同盟建站盟 aid=${bound.aid} ${bound.unionName || ''}`);
          }
          // 绑定同盟：把这次捕获记到发起上报的账号名下，供网页弹出「确定绑定同盟（X）吗？」
          if (ws && ws.__userId) features.recordCapturePending(ws.__userId, info);
        } catch (e) {
          console.warn('[ws] 游戏同盟绑定失败:', (e && e.message) || e);
        }
        if (n) {
          console.log(`[ws] allianceInfo: ${info.unionName || info.name || '-'} 人数 ${info.totalMember || '-'}`);
        }
        return { kind: 'allianceInfo', rows: n };
      }

      case 'battleReport': {
        const list = asList(msg.data);
        const cityName = msg.cityName || msg.city || (list[0] && list[0].cityName) || '';
        if (!cityName) throw new Error('cityName required');
        db.addBattleCity(cityName);
        const n = db.insertBattleReports(cityName, list);
        console.log(`[ws] battleReport: ${cityName}, ${n} rows`);
        return { kind: 'battleReport', rows: n };
      }

      case 'battleReportAI':
      case 'battle_report_ai':
      case 'battleAI': {
        const list = asList(msg.data);
        const tab = msg.tab || (list[0] && list[0].tab) || 'default';
        const n = db.insertBattleAi(tab, list);
        console.log(`[ws] battleReportAI: ${tab}, ${n} rows`);
        return { kind: 'battleReportAI', rows: n };
      }

      case 'battleReportOther':
      case 'battle_report_other': {
        const items = Array.isArray(msg.data) ? msg.data : [msg.data || msg];
        let n = 0;
        let fresh = 0;        // 真正新增的（库里原来没有这个 battleId）
        let teams = 0;
        const occCells = [];  // 本批「占领战报」推出的地图归属，循环结束一次性写库
        for (const item of items) {
          if (!item) continue;
          // 谁抓的（审计列，战报本身仍是同盟共享数据）
          const r = db.insertBattleOther({ ...item, ownerUid: Number((ws && ws.__userId) || 0) || null });
          n++;
          if (!r || !r.replaced) fresh++;
          teams += db.upsertTeamsFromBattle(item, clientId);
          // 战场沙盘「胜败推送」：新增战报按坐标广播一次我方胜负（绿=胜 / 红=负）
          try {
            const pushAid = Number((ws && ws.__allianceId) || 0);
            if (pushAid && r && !r.replaced && features.getWinPush(pushAid)) {
              const row = db.getBattleOtherById(r.id);
              if (row && row.x_coord != null && row.y_coord != null) {
                const union = db.allianceUnionName(pushAid);
                const side = union ? db.ourSideOf(row, union) : null;
                const outcome = side ? db.outcomeOf(Number(row.result), side) : null;
                if (outcome === 'win' || outcome === 'lose') {
                  bus.publish({
                    source: 'sandbox', type: 'sandbox.winpush', allianceId: pushAid,
                    x: Number(row.x_coord), y: Number(row.y_coord), outcome,
                    widName: row.wid_name || '',
                    attack: row.attack_union_name || '', defend: row.defend_union_name || '',
                    at: new Date().toISOString(),
                  });
                }
              }
            }
          } catch (e) { /* 推送失败不影响战报入库 */ }
          // 占领战报 = 这一格此刻归谁（实时数据，优先级高于地图帧 261/262）。
          // 只收新增（重传的旧战报不能把新归属盖回去），循环外一次性写库。
          // 攻方无盟时 allyName 留空，mapinfo 按字段合并会保留原有同盟。
          if (r && !r.replaced) {
            const row = db.getBattleOtherById(r.id);
            const res = Number(row && row.result);
            const ox = row && row.x_coord, oy = row && row.y_coord;
            if (row && ox != null && oy != null && (res === 2 || res === 3 || res === 18)) {
              occCells.push({
                wid: Number(ox) * 10000 + Number(oy), x: Number(ox), y: Number(oy),
                allyName: row.attack_union_name || '', ownerName: row.attack_name || ''
              });
            }
          }
        }
        try {
          const occAid = Number((ws && ws.__allianceId) || 0);
          if (occAid && occCells.length) {
            const wrote = mapinfo.upsertCells(occAid, occCells);
            if (wrote) console.log(`[ws] 占领战报回写地图归属 ${wrote} 格`);
          }
        } catch (e) { /* 地图表没建好不影响战报入库 */ }
        // 双方阵容顺手进队伍库，供「队伍查询」和屏幕识别反查
        // 新增/覆盖分开报：全是「覆盖」说明这一页之前就抓过，不是丢数据。
        console.log(`[ws] battleReportOther saved, ${n} rows (新增 ${fresh} / 覆盖 ${n - fresh}), +${teams} teams`);
        return { kind: 'battleReportOther', rows: n, fresh };
      }

      case 'marchAction': {
        const n = db.insertPcapAction(msg.data || {}, msg.clientId || clientId);
        const d = msg.data || {};
        console.log(`[ws] marchAction: ${d.action} → (${d.x},${d.y}) ${n ? 'new' : 'dup'}`);
        return { kind: 'marchAction', rows: n };
      }

      case 'marchTeam': {
        // 数据端解出「行军广播」帧后上报的实时行军队
        // 【2026-11-28 数据隔离】带上 WS 会话身份：归属 = 登录账号的盟（rootAid）/ 本人
        const r = march.handleWsMarchTeam(msg, clientId, ws);
        return r;
      }
      // 地图格子归属（cmd 261/262）：同一格会被不同「层」分几条消息带上，
      // 后端按字段合并，别用整行覆盖。
      case 'mapCell': {
        return mapinfo.handleWsMapCell(msg, clientId, ws);
      }

      // 郡内势力分布（cmd 725）
      case 'regionForce': {
        return mapinfo.handleWsRegionForce(msg, clientId, ws);
      }

      // 城池/关隘/要塞/码头的名字与归属（cmd 135）
      case 'cityInfo': {
        return mapinfo.handleWsCityInfo(msg, clientId, ws);
      }

      // 自家要塞/营垒（cmd 4155）：给据点补名字
      case 'fort': {
        return mapinfo.handleWsFort(msg, clientId, ws);
      }

      case 'enemySighting': {
        const n = db.insertSightEnemy(msg.data || {}, msg.clientId || clientId);
        const d = msg.data || {};
        console.log(`[ws] enemySighting: ${d.playerName} ${n ? 'new' : 'update'}`);
        return { kind: 'enemySighting', rows: n };
      }

      case 'teamStatus': {
        const d = msg.data || {};
        const n = db.insertTeamStatus(d, msg.clientId || clientId);
        console.log(`[ws] teamStatus: ${d.hero || d.name} ${d.status} ${d.countdown || ''} ${n ? 'new' : 'update'}`);
        return { kind: 'teamStatus', rows: n };
      }

      case 'buildStatus': {
        const d = msg.data || {};
        const n = db.insertBuildStatus(d, msg.clientId || clientId);
        console.log(`[ws] buildStatus: ${d.name} Lv.${d.level || '?'} ${d.countdown || ''} ${n ? 'new' : 'update'}`);
        return { kind: 'buildStatus', rows: n };
      }

      case 'baowu': {
        const list = asList(msg.data);
        const tab = msg.tab || (list[0] && list[0].tab) || 'default';
        const n = db.insertBaowuList(tab, list);
        console.log(`[ws] baowu: ${tab}, ${n} rows`);
        return { kind: 'baowu', rows: n };
      }

      case 'leaderboard': {
        const list = asList(msg.data);
        const n = db.insertLeaderboardList(list);
        console.log(`[ws] leaderboard: ${n} rows`);
        return { kind: 'leaderboard', rows: n };
      }

      case 'battleChallenge':
      case 'challenge': {
        const n = db.insertBattleChallenge(msg.data || msg);
        console.log(`[ws] battleChallenge: ${n} rows`);
        return { kind: 'battleChallenge', rows: n };
      }

      case 'attendance': {
        const n = db.insertAttendance(msg.data || [], msg.clientId || clientId);
        console.log(`[ws] attendance: ${n} new rows`);
        return { kind: 'attendance', rows: n };
      }

      default:
        throw new Error('unknown type: ' + type);
    }
  }

  server.listen(PORT, () => {
    console.log(`ALLIANCE OPS backend running on http://0.0.0.0:${PORT}`);
    console.log(`WebSocket also on ws://0.0.0.0:${PORT}`);
    console.log(`DB file: ${db.DB_PATH}`);
  });
})().catch((err) => {
  console.error('[bootstrap fatal]', err);
  process.exit(1);
});
