// 网上洛阳联机第一期本地原型服务器（零依赖，Node >= 18）
// 单服目标 200-500 人：兴趣区域(AOI)分格同步位置，全服聊天广播。
// 启动: BETA_CODES=code1,code2 PORT=8787 node server.mjs（本地默认只绑 127.0.0.1）
// 公网: DEPLOY_MODE=public + 强内测码/管理员令牌/举报日志/真实敏感词表，弱配置拒绝启动（见 config.mjs、DEPLOY.md）
// 不含任何云服务注册/部署逻辑；正式部署前需用户确认选型。
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, SERVER_VERSION } from './config.mjs';
import { Leaderboard } from './leaderboard.mjs';
import { IntimacySystem } from './intimacy.mjs';
import { Accounts, Buckets, openStore, parseUid, pwProblem, ERROR_TEXT, PROTO } from './accounts.mjs';
import { Friends } from './friends.mjs';
import { CloudSaves, Upload, Download, openSaves, CLOUD_TEXT } from './cloudsave.mjs';
import { Party, validLook } from './party.mjs'; // 同车乘客 + 小游戏 + 定制形象/共享车（2027-01-01 Muse施工，非Opus）
import { MahjongRooms } from './mahjong.mjs'; // 麻将四人房间（河南推倒胡，纯内存）
const intimacy = new IntimacySystem(); // 亲密值：身份一律用 UID（见 bondId），数值仍只在内存里，重启清零

const STARTED_AT = Date.now();
const CELL = 250;            // AOI 格边长(米)，订阅自身+周围8格 ≈ 750m 见方
const TICK_MS = 100;         // 10Hz 合并广播
const MAX_PAYLOAD = 4096;
const CHAT_MAX = 120; // 聊天/私聊限频走 config 令牌桶（CHAT_BURST 等），见下方 rateBuckets
const MSG_PER_SEC = 30;

// ---- 合规硬化（2026-12-29 Muse施工，非Opus）：敏感词/举报/管理处置/聊天日志 ----
// 敏感词来源优先级：SENSITIVE_WORDS(env,逗号分隔) > SENSITIVE_WORDS_FILE > 同目录 sensitive-words.txt
// 仓库内词表只是极小占位表，正式上线前必须换真实合规词表。命中处理 SENSITIVE_MODE=mask(默认打码)|reject(整条拒绝)
function loadSensitiveWords() {
  let raw = [];
  if (process.env.SENSITIVE_WORDS) raw = process.env.SENSITIVE_WORDS.split(/[,\n]/);
  else {
    const file = (process.env.SENSITIVE_WORDS_FILE || '').trim() ||
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'sensitive-words.txt');
    try {
      // 先 stat 再读（2026-12-30 Muse施工）：指向 FIFO 时 readFileSync 会
      // 永久阻塞、进程半启动；指向目录/超大文件同样不读。显式配置的坏
      // 文件由 config.mjs 拒绝启动，这里只保证不挂死；错误日志只报
      // 错误码不报路径（路径可能含运维目录结构）。
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 16 * 1024 * 1024)
        throw Object.assign(new Error('not a regular file or too large'), { code: 'EINVAL' });
      raw = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    } catch (e) { if ((process.env.SENSITIVE_WORDS_FILE || '').trim())
      console.error(`敏感词表读取失败 code=${e && e.code || 'unknown'}（路径不进进程日志）`); }
  }
  return [...new Set(raw.map(s => s.trim()).filter(s => s && !s.startsWith('#')))]
    .sort((a, b) => b.length - a.length); // 长词优先，避免短词先打码破坏长词匹配
}
const SENSITIVE_WORDS = loadSensitiveWords();

// ---- 启动配置校验（config.mjs）：本地只警告，DEPLOY_MODE=public 弱配置拒绝启动 ----
const { config: CFG, warnings: cfgWarnings, errors: cfgErrors } =
  parseConfig(process.env, { sensitiveWordCount: SENSITIVE_WORDS.length });
for (const w of cfgWarnings) console.warn('[config] 警告:', w);
if (cfgErrors.length) {
  for (const e of cfgErrors) console.error('[config] 拒绝启动:', e);
  process.exit(1);
}
const PORT = CFG.port, HOST = CFG.host, MAX_PLAYERS = CFG.maxPlayers;
const BETA_CODES = CFG.betaCodes, OPEN_ACCESS = CFG.openAccess;
const SENSITIVE_MODE = CFG.sensitiveMode;
const HEARTBEAT_TIMEOUT_MS = CFG.heartbeatTimeoutMs; // 无任何入站帧超时清理（见文末探活）
const HEARTBEAT_SWEEP_MS = CFG.heartbeatSweepMs;
const HEARTBEAT_PING_MS = CFG.heartbeatPingMs; // 服务器帧层 ping 探活间隔，0=关
const REPORT_GAP_MS = CFG.reportGapMs; // 同一举报者两次举报最小间隔(防刷)
// 未认证连接硬化（2026-12-30 Muse施工，非Opus）：hello 超时 + 同 IP/全服未认证并发上限
const HELLO_TIMEOUT_MS = CFG.helloTimeoutMs;
const MAX_UNAUTH_PER_IP = CFG.maxUnauthPerIp;
const MAX_UNAUTH_TOTAL = CFG.maxUnauthTotal;
const TRUST_PROXY = CFG.trustProxy;
// 内测码猜测限流（2026-12-30 Muse施工，非Opus）：同 IP 窗口内错满锁定+指数退避，
// 参数与口径见 config.mjs 与下方 authFails 注释
const AUTH_FAIL_MAX = CFG.authFailMax, AUTH_FAIL_WINDOW_MS = CFG.authFailWindowMs;
const AUTH_LOCK_MS = CFG.authLockMs, AUTH_LOCK_MAX_MS = CFG.authLockMaxMs;
const AUTH_FAIL_MEMORY_MS = CFG.authFailMemoryMs;
const ALLOWED_ORIGINS = CFG.allowedOrigins; // 空=不校验 Origin（兼容默认，见 config.mjs）
// 慢消费者背压两级上限（见 config.mjs 与下方 send/broadcastChat 注释）
const OUTBOUND_SOFT = CFG.outboundSoftBytes; // 以上丢可丢弃消息（states/聊天/系统广播/帧 ping）
const OUTBOUND_HARD = CFG.outboundHardBytes; // 以上断开慢消费者（必须送达消息永不静默丢弃）
// 聊天/私聊令牌桶（见 config.mjs）：全局与私聊分开，超限丢弃+sys提示不断线
const CHAT_BURST = CFG.chatBurst, CHAT_REFILL_MS = CFG.chatRefillMs;
const PM_BURST = CFG.pmBurst, PM_REFILL_MS = CFG.pmRefillMs;
// 入站字节预算 / 成功进入限频 / HTTP 请求头超时（见 config.mjs 对应注释）
const INBOUND_BURST = CFG.inboundBurstBytes, INBOUND_REFILL = CFG.inboundRefillBytesPerSec;
const JOIN_BURST = CFG.joinRateBurst, JOIN_REFILL_MS = CFG.joinRateRefillMs;
const HTTP_HEADERS_TIMEOUT_MS = CFG.httpHeadersTimeoutMs;
// 逐字间允许插入空白/符号/不可见格式符/组合记号分隔，防「敏 感 词」
// 「敏<零宽>感词」式绕过；大小写不敏感。分隔符类用 \p{Cf}（全部格式符：
// 双向控制/零宽/词连接/软连字符/标签符等）+ \p{M}（组合记号含变体选择
// 符）+ DEL/C1 全覆盖——2026-12-30 探针实证旧枚举漏 DEL/C1、组合记号、
// 补充变体选择符（U+E0100 起）、标签符（U+E0020 起）夹字均可绕过。
// 聊天/私聊正文与举报理由的不可见字符另由 cleanChatText 剥离（见下），
// 此处分隔符类是昵称等未剥离路径的纵深。可见标点夹字（如「违。禁」）不扩
// （防跨句误伤，属词表变体口径，见 README 已知限制）。
const SENSITIVE_SEP_CLASS = '\\s\\-_.·*~\\u007f-\\u009f\\p{Cf}\\p{M}';
const sensitiveRes = SENSITIVE_WORDS
  .map(w => w.normalize('NFKC')).filter(w => w)
  .map(w => new RegExp(
    [...w].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join(`[${SENSITIVE_SEP_CLASS}]*`), 'giu'));
const sensitiveSepRe = new RegExp(`[${SENSITIVE_SEP_CLASS}]`, 'gu');
function filterText(text) { // 返回 {text, hit}；mask 模式打码后 text 可广播，reject 模式 hit 时调用方整条丢弃
  if (!sensitiveRes.length || !text) return { text, hit: false };
  // NFKC 映射匹配（2026-12-30 Muse施工，非Opus）：探针实证全角拼写
  // （ｂａｄｗｏｒｄ）可绕过大小写不敏感匹配。匹配在逐码点 NFKC 后的
  // 副本上做、打码落回原文区间，正常正文不被规范化改写（全角标点/
  // 连字等原样保留，只在命中敏感词时整段打码）。重叠命中合并打码
  // （旧逐词替换只打先命中段，合并后多打重叠尾部，合规侧更严）。
  let norm = ''; const map = []; // norm 每 UTF-16 单位 -> 原文 [起, 止)
  for (let i = 0; i < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(i)), n = ch.normalize('NFKC');
    for (let j = 0; j < n.length; j++) map.push([i, i + ch.length]);
    norm += n; i += ch.length;
  }
  const spans = [];
  for (const re of sensitiveRes) { re.lastIndex = 0; let m;
    while ((m = re.exec(norm))) {
      if (!m[0]) { re.lastIndex++; continue; } // 空匹配防死循环（词表含纯分隔符时）
      spans.push([map[m.index][0], map[m.index + m[0].length - 1][1]]);
    } }
  if (!spans.length) return { text, hit: false };
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [spans[0]];
  for (const s of spans.slice(1)) {
    const last = merged[merged.length - 1];
    if (s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else merged.push(s);
  }
  let out = '', pos = 0;
  for (const [s, e] of merged) {
    out += text.slice(pos, s) + '*'.repeat(Math.max(2,
      [...text.slice(s, e).replace(sensitiveSepRe, '')].length));
    pos = e;
  }
  return { text: out + text.slice(pos), hit: true };
}
// 管理员令牌：仅 env 注入（经 config.mjs 校验），无令牌=管理功能整体禁用；绝不硬编码默认口令
const ADMIN_TOKEN = CFG.adminToken;
const tokenOk = t => { if (!ADMIN_TOKEN || typeof t !== 'string' || !t) return false;
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(t), h(ADMIN_TOKEN)); };
// ---- 聊天/举报日志落盘韧性（2026-12-30 Muse施工，非Opus）----
// 默认关，env 给路径才写（JSONL 追加）。含私聊，开启前须告知玩家并定留存周期。
// 探针实证的真缺口与口径（此前每条消息一次裸 fs.appendFile）：
//   隐私：日志只记打码后文本/昵称/id/举报理由与上下文，不记内测码/令牌/IP
//     （此口径保持）；但新建文件权限靠 umask（典型 0644/0660，同机其他
//     用户可读私聊/举报；systemd 示例的 UMask=0077 只是部署层兜底）。
//     现新建一律 0600，存量宽松权限启动警告（config.mjs，不擅自改）。
//   注入：JSON.stringify 本就转义换行/控制符，伪造不了新 JSONL 行；但
//     U+2028/U+2029、双向控制符（U+202A-202E 等）、DEL/NEL 会原样落盘，
//     在终端/日志查看器里可视觉伪造行或倒置文本。现序列化后把这些字符
//     改写为 \uXXXX 转义，JSON.parse 后逐字还原、物理上恒为一行。
//   增长：无上限、无轮换。现按 LOG_MAX_BYTES/LOG_MAX_FILES 大小轮换
//     （config.mjs，默认 10MiB×(1+3) 每类），软链指向的真实文件参与轮换、
//     软链本身不被 rename 掉；聊天与举报指向同一文件时共用同一写队列。
//   失败刷屏/背压：落盘失败（磁盘满等）此前每条聊天一行 console.error
//     且含文件路径，写队列亦无界。现每文件串行队列（保序、合并批量写），
//     队列上限 10000 行/8MiB，超限丢新行并计数；失败丢该批并计数，
//     错误日志每分钟至多一行、只报错误码与丢弃数（不含路径/内容）。
//   停机丢日志：异步落盘此前不纳入停机排空，进程 exit 可截断在途写。
//     现 shutdown 等待队列刷完（受既有兜底强退时限约束，见文末）；
//     二次信号强退与机器断电仍可能丢最近日志（不做逐条 fsync，聊天
//     速率下代价过高，举报同队列同口径）。
const CHAT_LOG_FILE = CFG.chatLogFile;
const REPORT_LOG_FILE = CFG.reportLogFile;
const LOG_MAX_BYTES = CFG.logMaxBytes, LOG_MAX_FILES = CFG.logMaxFiles;
const LOG_QUEUE_MAX_LINES = 10000, LOG_QUEUE_MAX_BYTES = 8 * 1024 * 1024;
let logWritten = 0, logDropped = 0, logWriteErrors = 0, logRotations = 0;
const logWriters = new Map(); // 真实文件路径 -> 写队列状态
function resolveLogTarget(file) { // 解析软链（含悬空软链）到真实落盘路径，轮换不动软链本身
  let cur = path.resolve(file);
  for (let i = 0; i < 10; i++) {
    let st; try { st = fs.lstatSync(cur); } catch { break; }
    if (!st.isSymbolicLink()) break;
    cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
  }
  try { return fs.realpathSync(cur); } catch { // 文件尚不存在：目录取真实路径
    try { return path.join(fs.realpathSync(path.dirname(cur)), path.basename(cur)); }
    catch { return cur; } }
}
function logWriterFor(file) {
  const target = resolveLogTarget(file);
  let w = logWriters.get(target);
  if (!w) { w = { file: target, queue: [], queuedBytes: 0, processing: false,
    waiters: [], lastErrLogAt: 0, suppressedErrs: 0 };
    logWriters.set(target, w); }
  return w;
}
function logErrorThrottled(w, code, droppedLines) { // 每文件每分钟至多一行，只报码与计数
  const now = Date.now();
  if (now - w.lastErrLogAt < 60000) { w.suppressedErrs++; return; }
  const suppressed = w.suppressedErrs; w.suppressedErrs = 0; w.lastErrLogAt = now;
  console.error(`日志落盘失败 code=${code || 'unknown'} 本批丢弃=${droppedLines}` +
    (suppressed ? ` 此前一分钟内抑制同类错误=${suppressed}` : '') +
    ` 累计丢弃=${logDropped}（路径与内容不进进程日志，查 /admin/status 计数）`);
}
const LOG_ESCAPE_RE = /[\u007f\u0085\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
function appendLog(file, obj) {
  if (!file) return;
  const line = JSON.stringify(obj).replace(LOG_ESCAPE_RE,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
  const w = logWriterFor(file), bytes = Buffer.byteLength(line);
  if (w.queue.length >= LOG_QUEUE_MAX_LINES || w.queuedBytes + bytes > LOG_QUEUE_MAX_BYTES) {
    logDropped++; logErrorThrottled(w, 'queue_full', 1); return; // 丢新行保旧行，聊天本身不受影响
  }
  w.queue.push({ line, bytes }); w.queuedBytes += bytes;
  pumpLog(w);
}
async function rotateLog(w) { // file -> file.1 -> ... -> file.N，更旧删除；MAX_FILES=0 直接删旧
  if (LOG_MAX_FILES === 0) { await fs.promises.unlink(w.file).catch(e => { if (e.code !== 'ENOENT') throw e; }); }
  else {
    await fs.promises.unlink(`${w.file}.${LOG_MAX_FILES}`).catch(e => { if (e.code !== 'ENOENT') throw e; });
    for (let i = LOG_MAX_FILES - 1; i >= 1; i--)
      await fs.promises.rename(`${w.file}.${i}`, `${w.file}.${i + 1}`)
        .catch(e => { if (e.code !== 'ENOENT') throw e; });
    await fs.promises.rename(w.file, `${w.file}.1`);
  }
  logRotations++;
}
async function pumpLog(w) {
  if (w.processing) return; w.processing = true;
  try {
    while (w.queue.length) {
      let batch = [], batchBytes = 0;
      try {
        let size = 0;
        try { const st = await fs.promises.stat(w.file);
          // 运行期路径被换成目录/FIFO/设备：报错丢批，绝不向 FIFO 阻塞写、
          // 也不把目录当日志轮换走（启动时 config 已拒非普通文件，此为纵深）。
          if (!st.isFile()) throw Object.assign(new Error('log target not a file'), { code: 'EISDIR' });
          size = st.size;
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (LOG_MAX_BYTES > 0 && size > 0 && size + w.queue[0].bytes > LOG_MAX_BYTES) {
          // 当前文件已满且本行放不下：先轮换（单行超上限时轮换后独占新文件，
          // 下一行再轮换，文件至多超上限一行）。外部 logrotate 改动靠每批 stat 察觉。
          await rotateLog(w); size = 0;
        }
        while (w.queue.length && batch.length < 200 && batchBytes < 65536) {
          const next = w.queue[0];
          if (batch.length && LOG_MAX_BYTES > 0 && size + batchBytes + next.bytes > LOG_MAX_BYTES) break;
          batch.push(w.queue.shift()); batchBytes += next.bytes; w.queuedBytes -= next.bytes;
        }
        await fs.promises.appendFile(w.file, batch.map(b => b.line).join(''), { mode: 0o600 });
        logWritten += batch.length;
      } catch (e) { // 失败丢该批（不重试堵队列），计数+限频报错；队列中其余行继续尝试
        if (!batch.length && w.queue.length) { // stat/轮换阶段失败：本批尚未取出，丢队首一行防死循环
          const dropped = w.queue.shift(); w.queuedBytes -= dropped.bytes; batch = [dropped];
        }
        logWriteErrors++; logDropped += batch.length;
        logErrorThrottled(w, e && e.code, batch.length);
      }
    }
  } finally {
    w.processing = false;
    if (!w.queue.length) { const waiters = w.waiters.splice(0); for (const r of waiters) r(); }
    else pumpLog(w);
  }
}
function flushLogs() { // 等所有写队列排空（停机排空用；调用方另设兜底时限）
  return Promise.all([...logWriters.values()].map(w =>
    (!w.processing && !w.queue.length) ? Promise.resolve()
      : new Promise(r => w.waiters.push(r))));
}
const reports = [];          // 举报内存队列（上限500，超出丢最旧）
const muteRegistry = new Map(); // 昵称 -> {until,mutedAt,minutes}（重连同名仍禁言，防踢后换连接绕过）
// ---- 管理状态持久化与重启恢复（2026-12-30 Muse施工，非Opus）----
// 亲核真缺口：禁言最长 7 天却纯内存，重启（部署/崩溃）即全部失效；踢人
// 无任何记录；举报虽可落 REPORT_LOG_FILE，重启后不回读、admin 查举报为
// 空。现沿用既有落盘口径分工，不另抄敏感内容：
//   举报：只存 REPORT_LOG_FILE 一份 JSONL，启动回读当前文件+轮换备份尾部
//     （每文件至多尾读 8MiB，防超大日志拖慢启动）恢复最近 500 条；恢复条
//     目标记 restored:true（其中玩家 id 是上一进程的，可能与新 id 撞号）。
//   禁言/处置记录：可选 STATE_FILE（默认关）JSON 快照，每次 mute/unmute/
//     kick 后同步原子写（同目录临时文件 0600+fsync+rename+目录 fsync，
//     软链解析到真实文件同日志口径），启动恢复未过期禁言与最近 500 条
//     处置记录（admin action:'actions' 可查，含踢人）。文件只含昵称/时间/
//     处置类型，不含内测码/令牌/IP/聊天内容；ack 回 persisted 明示是否落盘。
//   损坏不崩不静默吞：状态文件整体损坏/超大时改名隔离为 .corrupt-<时间>
//     保留证据再以空状态启动（隔离失败则禁止后续保存，防覆盖证据，计数+
//     警告）；单条条目/举报行损坏跳过并计数警告（只报计数，不报内容/路径）。
//     恢复数据逐字段校验重建，文件里塞的额外字段不进内存/ack。
//   过期清理：禁言到期即失效；举报队列/处置记录只保留 STATE_RETENTION_DAYS
//     （默认30天）窗口，启动恢复、写入、每小时巡检时清理，清理后回写快照。
//     日志文件本身不删（留存口径待主人定）。未设 STATE_FILE/REPORT_LOG_FILE
//     时行为与此前一致（纯内存），公网未设 STATE_FILE 启动大声警告。
const STATE_FILE = CFG.stateFile;
const STATE_RETENTION_MS = CFG.stateRetentionDays * 86400000;
const REPORTS_MAX = 500, ADMIN_ACTIONS_MAX = 500, MUTE_MAX = 10000;
const STATE_FILE_MAX_BYTES = 4 * 1024 * 1024, REPORT_RESTORE_TAIL_BYTES = 8 * 1024 * 1024;
const adminActions = [];     // 管理处置记录（mute/unmute/kick，上限500）
let stateRestoredMutes = 0, stateRestoredReports = 0, stateCorrupt = 0;
let stateExpiredDropped = 0, stateSaves = 0, stateSaveErrors = 0;
let statePersistBlocked = false, stateSaveErrAt = 0;
// ---- 昵称清洗/去重（2026-12-30 Muse施工，非Opus）----
// 探针实证旧 cleanName 只剥 <>&"' 与 C0：双向控制符（U+202E 等可视觉倒置/
// 冒充他人昵称）、零宽空格（「玩家0<零宽>」与「玩家0」肉眼无异却绕过重名
// 后缀与按名禁言）、纯不可见/纯组合记号昵称（肉眼空白）、DEL/C1/U+2028、
// 全角/分解式等价拼写（ＡＢＣ≠ABC、cafe+组合锐音≠café）全部原样放行；
// 16 单位 slice 还会劈开 emoji 代理对留孤立代理，重名后缀使 16 字昵称变
// 18 字（客户端举报框 slice(0,16) 会截断误报到原名玩家）。
// 现口径：NFKC 规范化（全角->半角、分解->组合、NBSP/全角空格->空格）；
// 剥 HTML 危险字符、C0/C1/DEL、双向控制符、行/段分隔、零宽空格/词连接符/
// BOM/软连字符/阿拉伯字母标记；保留 ZWNJ/ZWJ（波斯语正字法与 emoji 组合
// 序列需要，边缘与空格旁的连接符仍剥）；内部空白折叠为单空格；无可见
// 字符（只剩连接符/变体选择符/组合记号）回默认名；截断 16 个 UTF-16
// 单位（与客户端 name slice(0,16) 对账）且不劈代理对、不留尾随连接符。
// 去重按等价键（小写 + 去连接符/变体选择符）：大小写/全角/零宽变体视为
// 同名加后缀；系统保留名（客户端屏蔽逻辑已把「系统」当系统消息）同样加
// 后缀防冒充；后缀后总长仍 ≤16（截断基名腾位）。同名变体共用禁言与聊天
// 令牌桶（见 hello），防「原名在线时第二连接拿 -2 后缀绕禁言/限频」。
const NAME_MAX = 16;
const NAME_STRIP_CLASS = '<>&"\'\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c' +
  '\\u180e\\u200b\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2064' +
  '\\u2066-\\u2069\\ufeff';
const nameStripRe = new RegExp(`[${NAME_STRIP_CLASS}]`, 'g');
const nameBadRe = new RegExp(`[${NAME_STRIP_CLASS}]`);
const loneSurrogateRe = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const hasVisibleName = s => !!s.replace(/[\u200c\u200d\ufe00-\ufe0f\p{M}]/gu, '').trim();
function truncateName(s, max) {
  if (s.length <= max) return s;
  let t = s.slice(0, max);
  if (/[\ud800-\udbff]$/.test(t)) t = t.slice(0, -1); // 不劈开 emoji 代理对
  return t.replace(/[\u200c\u200d]+$/, '').trimEnd();
}
const DEFAULT_NAME = '洛阳市民';
function tidyName(n) { // 清洗但不截断；没有可见字符返回空串
  let s = n.normalize('NFKC').replace(nameStripRe, '').replace(loneSurrogateRe, '');
  s = s.replace(/\s+/g, ' ').replace(/^[\s\u200c\u200d]+|[\s\u200c\u200d]+$/g, '');
  return hasVisibleName(s) ? s : '';
}
function cleanName(n) {
  if (typeof n !== 'string') return DEFAULT_NAME; // 对象/数组/数字冒充昵称一律默认名
  return truncateName(tidyName(n), NAME_MAX) || DEFAULT_NAME;
}
// ---- 聊天/私聊正文清洗（2026-12-30 Muse施工，非Opus）----
// 探针实证旧口径（只剥 C0 后 trim/slice(120)）：双向控制符（U+202A-202E/
// U+2066-2069/U+061C/U+200E/U+200F）、零宽/词连接符/BOM/软连字符、
// DEL/C1、行段分隔（U+2028/U+2029）、标签符全部原样广播——气泡与聊天行
// 可视觉倒置/伪造；纯不可见、纯组合记号、纯 ZWJ/VS 正文照发（空泡刷屏
// 且占令牌）；单基字叠 100 个组合记号（Zalgo）不封顶；slice(120) 劈开
// emoji 代理对留孤立代理。现口径（正文与举报理由同口径，昵称走 cleanName 另套）：
//   剥全部格式符 \p{Cf}（双向/零宽/软连字符/阿拉伯字母标记/标注符等），
//   例外 ZWNJ/ZWJ 仅夹在可见字符间保留（波斯语正字法、emoji 组合序列；
//   边缘/空格旁/连叠的连接符剥）；黑旗 U+1F3F4 后的地区旗标签序列
//   （U+E0020-E007F，以 U+E007F 收尾、至多 10 个）完整才保留，不完整
//   序列整段丢弃。RTL 文本靠隐式双向算法排版，显式嵌入/隔离符在短聊
//   天里无正当用途，剥离只影响极少数标点落位。
//   换行类（\n/\r/\t/U+0085/U+2028/U+2029 等）转空格：聊天行/气泡是单行
//   显示，多行语义本不存在，转空格保词界（旧口径直接删会把两词粘连）；
//   其余 C0/DEL/C1、孤立代理、对象替换符剥；不可见填充符（U+115F/
//   U+1160/U+3164/U+FFA0/U+2800）转空格。
//   组合记号须有基字且每基字至多 4 个（越南语/泰语/希伯来语等正常叠加
//   ≤3，Zalgo 封顶）；变体选择符须有基字且每基字至多 1 个（❤️/✈️ 与
//   汉字字形变体保留，堆叠剥）。正常中文/emoji/标点/空格原样保留，
//   不做 NFKC 改写（全角等只在敏感词匹配侧规范化，见 filterText）。
//   清洗后无可见字符（纯不可见/纯记号）返回空串，调用方与空白同口径
//   丢弃且不占聊天令牌。截断 120 个 UTF-16 单位不劈代理对、不留尾随
//   连接符/不完整标签序列。
const CHAT_MARK_MAX = 4;
const chatCfRe = /^\p{Cf}$/u, chatMarkRe = /^\p{M}$/u;
const isChatVS = cp => (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
function cleanChatText(input) {
  if (typeof input !== 'string') return '';
  const cps = [...input];
  let out = '', prevVisible = false, markRun = 0, vsRun = 0, pendingTags = null;
  for (let i = 0; i < cps.length; i++) {
    const ch = cps[i], cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x0d ||
        cp === 0x85 || cp === 0x2028 || cp === 0x2029 ||
        cp === 0x115f || cp === 0x1160 || cp === 0x3164 || cp === 0xffa0 || cp === 0x2800) {
      out += ' '; prevVisible = false; markRun = vsRun = 0; pendingTags = null; continue;
    }
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || (cp >= 0xd800 && cp <= 0xdfff) ||
        cp === 0x2065 || (cp >= 0xfff0 && cp <= 0xfff8) || cp === 0xfffc) continue;
    if (cp >= 0xe0020 && cp <= 0xe007f) { // 标签符：只收黑旗后的完整地区旗序列
      if (pendingTags !== null && pendingTags.length < 10) {
        pendingTags.push(ch);
        if (cp === 0xe007f) { out += pendingTags.join(''); pendingTags = null; }
      } else pendingTags = null;
      continue;
    }
    if (chatCfRe.test(ch)) {
      if (cp === 0x200c || cp === 0x200d) { // ZWNJ/ZWJ 仅夹在可见字符间保留
        const next = cps[i + 1], ncp = next ? next.codePointAt(0) : 0;
        if (prevVisible && next && ncp >= 0x20 && !(ncp >= 0x7f && ncp <= 0x9f) &&
            !/\s/u.test(next) && !chatCfRe.test(next) && !chatMarkRe.test(next)) {
          out += ch; prevVisible = false; markRun = vsRun = 0; pendingTags = null;
        }
      }
      continue; // 其余格式符全剥
    }
    if (isChatVS(cp)) {
      if (prevVisible && vsRun === 0) { out += ch; vsRun = 1; }
      continue;
    }
    if (chatMarkRe.test(ch)) {
      if (prevVisible && markRun < CHAT_MARK_MAX) { out += ch; markRun++; }
      continue;
    }
    out += ch;
    prevVisible = !/\s/u.test(ch);
    if (prevVisible) { markRun = 0; vsRun = 0; }
    pendingTags = cp === 0x1f3f4 ? [] : null;
  }
  let s = out.trim();
  if (!s.replace(/[\s\p{M}\u200c\u200d]/gu, '')) return ''; // 纯不可见/纯记号不发
  if (s.length > CHAT_MAX) {
    s = s.slice(0, CHAT_MAX);
    if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1); // 不劈开 emoji 代理对
    s = s.replace(/[\u200c\u200d]+$/, '')
      .replace(/[\u{e0020}-\u{e007e}]+$/u, '').trimEnd(); // 不留尾随连接符/半截标签序列
  }
  return s;
}
const nameKey = s => s.replace(/[\u200c\u200d\ufe00-\ufe0f]/g, '').toLowerCase();
const RESERVED_NAME_KEYS = new Set(['系统', '系统消息', 'sys', 'system',
  '管理员', 'admin', 'gm', '官方', '服务器']);
function assignName(base) { // players 在模块后部定义，hello 调用时已就绪
  const taken = new Set([...players.values()].map(q => nameKey(q.name)));
  if (!taken.has(nameKey(base)) && !RESERVED_NAME_KEYS.has(nameKey(base))) return base;
  for (let i = 2; ; i++) {
    const suffix = '-' + i;
    const cand = truncateName(base, NAME_MAX - suffix.length) + suffix;
    if (!taken.has(nameKey(cand)) && !RESERVED_NAME_KEYS.has(nameKey(cand)) && !accounts.named(cand)) return cand; // 后缀名也不撞别人占下的名字
  }
}
// ---- 账号与好友 ---- 账号记录、凭证、落盘在 accounts.mjs；好友关系在 friends.mjs；这里只管协议和会话。
// 协议第 2 版（hello 带 proto:2）：
//   {t:'register',proto,code,name} → {t:'account',proto,account:{name,uid},key}，回完就断。人这时已经在城里，但还没上线，别人看不见
//   {t:'hello',proto,code,uid,key,name,friends,…} → welcome 多带 proto 与 account:{name,uid[,key]}（有 key 说明换了新凭证）
//   不成一律 {t:'error',code,text[,retryAfterMs]}，code 见 accounts.mjs 的 ERROR_TEXT
// 密码与云存档（仍是第 2 版，都是新增的，老客户端不发也不受影响）：
//   register 可带 pw；account 回来时 pw:true/false 说明设没设上
//   {t:'login',proto,code,who:UID 或名字,pw} → {t:'account',…,key,pw:true,cloud:概况或 null}，回完就断，之后照常 hello
//   welcome 多带 cloud:{pw,save:概况或 null[,down:true]}。概况 = {rev,hash,bytes,at,dev,coins,stamps}，见 cloudsave.mjs
//   {t:'password',pw,old} → {t:'password_ack',ok[,code,text,retryAfterMs]}
//   {t:'cloud_put',id,seq,parts,data[,bytes,hash,base,dev]}（方括号里的只在头一片）→ 收齐或出错时回一条 {t:'cloud_ack',id,ok[,code,text,cloud,retryAfterMs]}
//   {t:'cloud_get',id,seq} → 从 seq 起给一批 {t:'cloud_part',id,seq,parts,data[,cloud]}，收齐这批再要下一批
// 不带 proto 的是第 1 版：只有名字的老客户端和直达链接，按访客进城，没有账号和好友，也不能用别人注册过的名字。
const HOME = path.dirname(fileURLToPath(import.meta.url));
const IDENTITY_SECRET = (process.env.IDENTITY_SECRET || '').trim();
if (IDENTITY_SECRET.length < 32)
  console.warn('[config] 提醒: ' + (IDENTITY_SECRET ? 'IDENTITY_SECRET 不足 32 位，未采用' : '未设 IDENTITY_SECRET') +
    '：凭证密钥改用账号目录里自动生成的 identity.key，磁盘一清空，老玩家就得换新 UID');
// 账号名比对再严一档：空格、横杠、点这些也不算数，免得「小 满」「小-满」冒充「小满」
const acctKey = s => nameKey(s).replace(/[\s\-_.·*~]/g, '');
function checkName(raw) { // 注册名：不合格就说哪儿不行，不替玩家改字
  const name = typeof raw === 'string' ? tidyName(raw) : '', key = acctKey(name);
  if (!key) return { code: 'name_empty' };
  if (name.length > NAME_MAX) return { code: 'name_long' };
  if (filterText(name).hit) return { code: 'name_word' };
  if (RESERVED_NAME_KEYS.has(key) || key === acctKey(DEFAULT_NAME) || parseUid(name)) return { code: 'name_reserved' };
  return { name };
}
const accounts = new Accounts({ nameKey: acctKey, checkName, store: openStore(process.env, HOME),
  secret: IDENTITY_SECRET.length < 32 ? '' : IDENTITY_SECRET,
  nameBusy: key => [...players.values()].some(q => acctKey(q.name) === key || acctKey(q.baseName) === key) }); // 访客没有占名，但人正在城里就算重名
const friends = new Friends({ accounts });
if (accounts.size) console.log(`[accounts] 读回账号 ${accounts.size} 个`);
for (const a of accounts.byUid.values()) for (const uid of a.blocked) intimacy.block(a.uid, uid);
process.on('exit', () => accounts.flush()); // 正常停机、二次信号、运行期错误退出都从这儿走；只有 SIGKILL 和断电会丢最近一秒
const refuse = (p, { code, retryAfterMs }) => {
  send(p, { t: 'error', code, text: ERROR_TEXT[code], ...(retryAfterMs ? { retryAfterMs } : {}) }); closeConn(p); };
const sendAccount = (p, r, more) => { send(p, { t: 'account', proto: PROTO, account: { name: r.account.name, uid: r.account.uid }, key: r.key, ...more }); closeConn(p); };
// 算密码哈希要等线程池。等的时候这条连接别的话一概不理（p.busy），免得一条连接塞进好几件事。
// 握手倒计时也先停下：机器忙时一次要算好几秒，不能算着算着把人掐了。不会一直占着，算完两条路都会断开
const whileBusy = (p, job) => { p.busy = true; clearTimeout(p.helloTimer); job.catch(e => { console.error('[accounts] 密码处理出错', e?.code || e?.name || ''); refuse(p, { code: 'pw_busy' }); }).finally(() => { p.busy = false; }); };
function handleRegister(p, m) {
  const withPw = m.pw !== undefined && m.pw !== '', why = withPw ? pwProblem(m.pw) : '';
  if (why) return refuse(p, { code: why }); // 密码不合格就先别占名字
  const r = accounts.register(m.name, p.ip);
  if (!r.ok) return refuse(p, r);
  if (!withPw) return sendAccount(p, r);
  whileBusy(p, accounts.setPassword(r.account, m.pw, undefined, p.ip).catch(() => ({ ok: false })).then(s => {
    if (p.closed) return accounts.abandon(r.account); // 算完人已经走了，凭证送不到：名字放出来，他回头再起还能用
    sendAccount(p, r, { pw: s.ok }); // 密码没设上也把号给他，页面上说一声
  }));
}
function handleLogin(p, m) {
  whileBusy(p, accounts.loginPassword({ who: m.who, pw: m.pw, ip: p.ip }).then(r => r.ok ? sendAccount(p, r, { pw: true, cloud: cloud.meta(r.account.uid) || null }) : refuse(p, r)));
}
function handlePassword(p, m) {
  const ack = r => send(p, { t: 'password_ack', ok: r.ok, ...(r.ok ? {} : { code: r.code, text: ERROR_TEXT[r.code] }), ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}) });
  if (!p.me) return ack({ ok: false, code: 'need_account' });
  if (p.pwBusy) return ack({ ok: false, code: 'pw_busy' });
  p.pwBusy = true;
  accounts.setPassword(p.me, m.pw, m.old, p.ip).catch(() => ({ ok: false, code: 'pw_busy' })).then(r => { p.pwBusy = false; ack(r); });
}
// ---- 云存档 ---- 一个会话同时只传一样（p.xfer），上传下载都算；存取和核对在 cloudsave.mjs
const cloud = new CloudSaves({ store: openSaves(process.env, HOME) }), cloudRate = new Buckets(Date.now);
const cloudView = a => { const save = cloud.meta(a.uid); return { pw: !!a.pw, save: save || null, ...(save === undefined ? { down: true } : {}) }; }; // 读不了要明说，别让客户端当成「没存过」拿本机的盖上来
function cloudAck(p, id, r) { send(p, { t: 'cloud_ack', id: Number.isInteger(id) ? id : 0, ok: r.ok === true, ...(r.ok ? {} : { code: r.code, text: CLOUD_TEXT[r.code] }), ...(r.cloud !== undefined ? { cloud: r.cloud } : {}), ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}) }); }
function handleCloud(p, m, now) {
  const no = (code, more) => { p.xferBad = m.id; cloudAck(p, m.id, { ok: false, code, ...more }); }, put = m.t === 'cloud_put', L = cloud.limits;
  if (!p.me) return no('need_account');
  let x = p.xfer; if (x && !x.saving && x.stale(now, L)) x = p.xfer = null;
  if (m.seq === 0) {
    if (x) return no('cloud_busy');
    const wait = cloudRate.take(m.t + p.me.uid, ...L[put ? 'put' : 'get']); if (wait) return no('cloud_rate', { retryAfterMs: wait });
    if (put) { const r = Upload.open(m, now); if (r.code) return no(r.code); x = p.xfer = r.up; }
    else { if (!Number.isInteger(m.id) || m.id < 1) return no('cloud_bad'); const r = cloud.read(p.me.uid); if (!r) return no(r === null ? 'cloud_none' : 'cloud_down'); cloud.stats.gets++; x = p.xfer = new Download(m.id, r, now); }
  } else if (!x || x.saving || (x instanceof Upload) !== put || x.id !== m.id) return x || p.xferBad === m.id ? undefined : no('cloud_bad'); // 作废了的只回一声，后面还在路上的片不再一片一回；正传着别的也不理
  if (!put) {
    if (m.seq !== x.next) { p.xfer = null; return no('cloud_bad'); }
    for (const part of x.batch(L.window, now)) send(p, part);
    if (x.next >= x.parts) p.xfer = null;
    return;
  }
  const bad = x.add(m, now); if (bad) { p.xfer = null; return no(bad); }
  if (x.save === undefined) return;
  x.saving = true; // 收齐了就写，人这时断线也照写：关页面前最后那一传就靠它
  cloud.put(p.me.uid, x).then(r => { if (p.xfer === x) p.xfer = null; cloudAck(p, x.id, r); });
}
// hello 里的账号核对。返回 {account, key?}（访客 account 为 null）或 {code}
function helloAccount(m, guestName, ip) {
  const proto = m.proto === undefined ? 1 : m.proto;
  if (!Number.isInteger(proto) || proto < 1) return { code: 'bad_proto' };
  if (proto === 1) return accounts.named(guestName) ? { code: 'name_taken' } : { account: null };
  if (m.uid === undefined || m.key === undefined) return { code: 'need_account' };
  const r = accounts.login(m);
  if (r.ok || r.code !== 'lost') return r;
  const again = accounts.register(m.name, ip); // 名册和密钥都丢过：名字还空着就换发新 UID，不把老玩家拦在门外
  return again.ok ? again : { code: again.code, retryAfterMs: again.retryAfterMs };
}
const sessionOf = uid => players.get(friends.session(uid)); // UID → 这个人现在的连接
const sendFriends = a => { const q = a && sessionOf(a.uid); if (q) send(q, { t: 'friends', ...friends.view(a) }); };
const tellFriends = (a, on) => { for (const uid of friends.online(a)) { const q = sessionOf(uid); if (q) send(q, { t: 'friend_on', uid: a.uid, on }); } };
function handleFriend(p, m) {
  const action = typeof m.action === 'string' ? m.action.slice(0, 16) : '';
  const ack = r => send(p, { t: 'friend_ack', action, ok: r.ok, ...(r.code ? { code: r.code } : {}),
    ...(r.who ? { uid: r.who.uid, name: r.who.name } : {}), ...(r.became ? { became: true } : {}),
    ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}) });
  if (!p.me) return ack({ ok: false, code: 'need_account' });
  const r = friends.act(p.me, action, m.who);
  ack(r);
  if (!r.ok) return;
  sendFriends(p.me); sendFriends(r.who);
  const q = r.who && sessionOf(r.who.uid);
  if (!q) return;
  if (action === 'add' && !r.became) send(q, { t: 'friend_req', uid: p.me.uid, name: p.me.name });
  else if (action === 'accept' || r.became) send(q, { t: 'friend_yes', uid: p.me.uid, name: p.me.name });
}
// ---- 亲密值的身份 ---- 有账号的一律用 UID；访客没有 UID，用「guest:名字」顶着，不会和谁的 UID 撞上
const bondId = q => q.me ? q.me.uid : 'guest:' + q.baseKey;
const bondName = id => accounts.get(id)?.name || [...players.values()].find(q => bondId(q) === id)?.baseName || id.replace(/^guest:/, '');
// 对方可以报会话 id、UID 或名字（老写法 /qinmi 名字）。返回 {id, q}：q 是对方的连接，不在线为空
function bondTarget(m) {
  const near = playerById(m.toId); if (near) return { id: bondId(near), q: near };
  const text = typeof m.toName === 'string' ? m.toName.trim().slice(0, 32) : ''; if (!text) return { id: null };
  const a = accounts.find(text); if (a) return { id: a.uid, q: sessionOf(a.uid) };
  const key = nameKey(text), q = [...players.values()].find(q => q.baseKey === key || nameKey(q.name) === key);
  return q ? { id: bondId(q), q } : { id: 'guest:' + key };
}
const bondView = (pair, me) => { const uid = pair.a === me ? pair.b : pair.a; return { name: bondName(uid), uid, ...pair }; }; // 从 me 这边看：对方是谁
const validStateName = s => typeof s === 'string' && s.length >= 1 && s.length <= 64 &&
  !nameBadRe.test(s) && hasVisibleName(s);
function pruneExpired(now) { // 返回是否有清理（调用方决定是否回写快照）
  let changed = false;
  for (const [name, m] of muteRegistry)
    if (m.until <= now) { muteRegistry.delete(name); changed = true; }
  const cutoff = now - STATE_RETENTION_MS;
  while (reports.length && reports[0].ts < cutoff) { reports.shift(); changed = true; }
  while (adminActions.length && adminActions[0].ts < cutoff) { adminActions.shift(); changed = true; }
  return changed;
}
function saveState() { // 同步原子写；成功 true，未配置/被隔离阻止/失败 false（不抛错拖垮处置）
  if (!STATE_FILE) return false;
  if (statePersistBlocked) { stateSaveErrors++; return false; }
  pruneExpired(Date.now());
  const payload = JSON.stringify({ version: 1, savedAt: Date.now(),
    mutes: [...muteRegistry].map(([name, m]) => ({ name, ...m })),
    adminActions }).replace(LOG_ESCAPE_RE,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const target = resolveLogTarget(STATE_FILE), dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-` +
    crypto.randomBytes(6).toString('hex'));
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, payload);
    fs.fchmodSync(fd, 0o600); // umask 再严也恒 0600，不靠部署层 UMask
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, target); // 同目录 rename 原子替换，崩溃不留半截快照
    try { const dfd = fs.openSync(dir, 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
    stateSaves++; return true;
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    stateSaveErrors++;
    const now = Date.now(); // 失败限频报错，只报错误码不含路径/内容
    if (now - stateSaveErrAt >= 60000) { stateSaveErrAt = now;
      console.error(`状态落盘失败 code=${e && e.code || 'unknown'} 累计失败=${stateSaveErrors}（禁言/处置记录重启后可能丢失）`); }
    return false;
  }
}
function recordAdminAction(entry) { // 记处置记录并落盘，返回是否已持久化
  adminActions.push(entry);
  if (adminActions.length > ADMIN_ACTIONS_MAX)
    adminActions.splice(0, adminActions.length - ADMIN_ACTIONS_MAX);
  return saveState();
}
function quarantineStateFile(target, why) { // 损坏快照改名保留证据；隔离失败禁止覆盖
  const aside = `${target}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  try { fs.renameSync(target, aside);
    console.warn(`[state] 状态文件${why}，已隔离保留（.corrupt- 后缀）并以空状态启动，禁言/处置记录未恢复`);
  } catch { statePersistBlocked = true;
    console.error(`[state] 状态文件${why}且隔离失败：为防覆盖证据，本进程禁止写入状态文件，请人工处理后重启`); }
}
function loadStateFile(now) {
  if (!STATE_FILE) return;
  const target = resolveLogTarget(STATE_FILE);
  let raw;
  try {
    const st = fs.statSync(target);
    if (st.size > STATE_FILE_MAX_BYTES) { stateCorrupt++; return quarantineStateFile(target, '超过 4MiB 上限'); }
    raw = fs.readFileSync(target, 'utf8');
  } catch (e) { if (e.code === 'ENOENT') return; // 首次运行无文件，正常
    stateCorrupt++; console.warn(`[state] 状态文件读取失败 code=${e.code || 'unknown'}，以空状态启动`); return; }
  if (!raw.trim()) return; // 预建空文件视为无状态
  let data; try { data = JSON.parse(raw); } catch { stateCorrupt++;
    return quarantineStateFile(target, 'JSON 损坏'); }
  if (!data || data.version !== 1 || !Array.isArray(data.mutes) || !Array.isArray(data.adminActions)) {
    stateCorrupt++; return quarantineStateFile(target, '结构/版本不符'); }
  for (const m of data.mutes.slice(0, MUTE_MAX)) {
    if (!m || !validStateName(m.name) || !Number.isFinite(m.until) ||
        m.until > now + 7 * 86400000 + 3600000) { stateCorrupt++; continue; } // 超 7 天上限视为损坏，不恢复
    if (m.until <= now) { stateExpiredDropped++; continue; }
    muteRegistry.set(m.name, { until: m.until,
      mutedAt: Number.isFinite(m.mutedAt) ? m.mutedAt : null,
      minutes: Number.isFinite(m.minutes) ? m.minutes : null });
    stateRestoredMutes++;
  }
  for (const a of data.adminActions.slice(-ADMIN_ACTIONS_MAX)) {
    if (!a || !['mute', 'unmute', 'kick'].includes(a.action) || !validStateName(a.name) ||
        !Number.isFinite(a.ts) || a.ts > now + 300000) { stateCorrupt++; continue; }
    if (a.ts < now - STATE_RETENTION_MS) { stateExpiredDropped++; continue; }
    adminActions.push({ ts: a.ts, action: a.action, name: a.name,
      ...(Number.isFinite(a.minutes) ? { minutes: a.minutes } : {}),
      ...(typeof a.online === 'boolean' ? { online: a.online } : {}),
      ...(typeof a.wasMuted === 'boolean' ? { wasMuted: a.wasMuted } : {}) });
  }
}
function cleanRestoredReport(o, now) { // 逐字段校验重建；返回条目/'expired'/null(损坏)
  if (!Number.isFinite(o.ts) || o.ts > now + 300000) return null;
  if (o.ts < now - STATE_RETENTION_MS) return 'expired';
  const who = w => (w && Number.isInteger(w.id) && w.id >= 0 && validStateName(w.name))
    ? { id: w.id, name: w.name } : null;
  const reporter = who(o.reporter), target = who(o.target);
  if (!reporter || !target || typeof o.reason !== 'string' || o.reason.length > 500 ||
      !Array.isArray(o.context) || o.context.length > 10) return null;
  const context = [];
  for (const c of o.context) {
    if (!c || !Number.isFinite(c.ts) || !['chat', 'pm'].includes(c.kind) ||
        typeof c.text !== 'string' || c.text.length > 500) return null;
    // 恢复条目同清洗口径：旧版日志里未清洗的理由/上下文（双向符等）
    // 不得借重启回读重新进管理队列；敏感词按当前词表再打码（更严）。
    context.push({ ts: c.ts, kind: c.kind,
      text: filterText(cleanChatText(c.text)).text,
      ...(Number.isInteger(c.toId) ? { toId: c.toId } : {}) });
  }
  return { ts: o.ts, reporter, target,
    reason: filterText(cleanChatText(o.reason)).text, context, restored: true };
}
function restoreReports(now) {
  if (!REPORT_LOG_FILE) return;
  const real = resolveLogTarget(REPORT_LOG_FILE);
  const files = []; // 旧到新：轮换备份 .N...1 再当前文件
  for (let i = LOG_MAX_FILES; i >= 1; i--) files.push(`${real}.${i}`);
  files.push(real);
  for (const file of files) {
    let text;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) { stateCorrupt++; continue; }
        const len = Math.min(st.size, REPORT_RESTORE_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, st.size - len);
        text = buf.toString('utf8');
        if (len < st.size) text = text.slice(text.indexOf('\n') + 1); // 丢弃尾读截断的首行
      } finally { fs.closeSync(fd); }
    } catch (e) { if (e.code !== 'ENOENT') { stateCorrupt++;
      console.warn(`[state] 举报日志恢复读取失败 code=${e.code || 'unknown'}，该文件跳过`); } continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { stateCorrupt++; continue; }
      const isReport = o && (o.kind === 'report' ||
        (o.kind === undefined && o.reporter && o.target)); // 兼容加 kind 前的旧举报行
      if (!isReport) { // 与聊天同文件混写时 chat/pm 行正常跳过，其余算损坏
        if (!o || !['chat', 'pm'].includes(o.kind)) stateCorrupt++;
        continue;
      }
      const entry = cleanRestoredReport(o, now);
      if (entry === 'expired') stateExpiredDropped++;
      else if (!entry) stateCorrupt++;
      else { reports.push(entry); stateRestoredReports++; }
    }
  }
  reports.sort((a, b) => a.ts - b.ts);
  if (reports.length > REPORTS_MAX) reports.splice(0, reports.length - REPORTS_MAX);
}
{ // 启动恢复：只报计数，不报昵称/内容/路径
  const now = Date.now();
  loadStateFile(now); restoreReports(now);
  if (stateRestoredMutes || stateRestoredReports || adminActions.length)
    console.log(`[state] 重启恢复：禁言 ${stateRestoredMutes} 条、举报 ${stateRestoredReports} 条、处置记录 ${adminActions.length} 条`);
  if (stateCorrupt || stateExpiredDropped)
    console.warn(`[state] 恢复时跳过损坏条目/行 ${stateCorrupt} 个、过期条目 ${stateExpiredDropped} 个（内容不进进程日志）`);
}
const statePruneTimer = setInterval(() => { // 每小时过期清理，清理后回写快照
  if (pruneExpired(Date.now()) && STATE_FILE) saveState();
}, 3600000);
statePruneTimer.unref?.();
// ---- 聊天/私聊令牌桶限频（2026-12-30 Muse施工，非Opus）----
// 探针实证旧口径（全局/私聊共用写死 800ms 间隔、静默丢弃）：连发 5 条只过
// 1 条且发送者无任何提示（正常短句连发被吞）；全局发言后立刻私聊也被堵；
// 每 850ms 一条可持续无限刷（75 条/分全服广播）；断线重连间隔即重置。
// 现口径：全局（burst 默认3、2秒回充1，持续30条/分）与私聊（burst默认5、
// 1秒回充1，持续60条/分）分开令牌桶，短时连发不误伤、持续刷屏压得住；
// 超限只丢该条、回 sys 提示（含 code/retryAfterMs，旧客户端只显示 text，
// 不走 error 通道防被当致命错误断线），提示本身每人 5 秒最多一条防反刷；
// 桶按最终昵称保存（同禁言口径），重连同名不重置。敏感词 reject 也占令牌
// （防试探刷）；空白/非字符串/私聊目标不存在/被禁言不占令牌；/report 走
// 自己的 30 秒限流不占聊天令牌。表情等应用消息本服暂无此类型，不另设桶。
// 注册表防无界增长：条目在双桶都回满且闲置超 10 分钟后可回收，hello 时
// 顺带清扫（上限 10000 条，超了按插入序淘汰最旧；被淘汰者下次满桶起步，
// 只影响极端 churn 下的限频精度，不影响正常玩家）。
const rateBuckets = new Map(); // 昵称 -> {chat:{tokens,at}, pm:{tokens,at}, noticeAt:{chat,pm}}
function rateBucketFor(name, now) {
  let r = rateBuckets.get(name);
  if (!r) {
    if (rateBuckets.size >= 10000) { // 先清闲置回满的，仍超则淘汰最旧
      for (const [k, v] of rateBuckets)
        if (now - Math.max(v.chat.at, v.pm.at) > Math.max(CHAT_BURST * CHAT_REFILL_MS, PM_BURST * PM_REFILL_MS) + 600000) rateBuckets.delete(k);
      while (rateBuckets.size >= 10000) rateBuckets.delete(rateBuckets.keys().next().value);
    }
    r = { chat: { tokens: CHAT_BURST, at: now }, pm: { tokens: PM_BURST, at: now }, noticeAt: { chat: 0, pm: 0 } };
    rateBuckets.set(name, r);
  }
  return r;
}
function takeToken(bucket, burst, refillMs, now) { // 成功返回 0，超限返回建议等待毫秒
  bucket.tokens = Math.min(burst, bucket.tokens + Math.max(0, now - bucket.at) / refillMs);
  bucket.at = now;
  if (bucket.tokens >= 1) { bucket.tokens -= 1; return 0; }
  return Math.ceil((1 - bucket.tokens) * refillMs);
}
function rateNotice(p, kind, retryAfterMs, now) { // 超限提示限频，防提示本身被刷成洪水
  if (now - p.rate.noticeAt[kind] < 5000) return; p.rate.noticeAt[kind] = now;
  send(p, { t: 'sys', code: kind === 'chat' ? 'chat_rate' : 'pm_rate', retryAfterMs,
    text: kind === 'chat' ? '发言太频繁，稍等一下再发' : '私聊太频繁，稍等一下再发' });
}

const players = new Map();   // id -> player
const party = new Party({ players, send, byUid: uid => sessionOf(uid) }); // 同车/小游戏，纯内存
const mahjong = new MahjongRooms({ players, send, byUid: uid => sessionOf(uid), busy: p => party.busy(p) }); // 麻将房间
// 排行榜（2026-12-30 Muse施工，非Opus）：身份=昵称基名等价键（后缀连接同人），
// 成绩客户端上报+服务端合理性校验，防刷边界见 LEADERBOARD.md；文件可选默认纯内存
const leaderboard = new Leaderboard({ file: CFG.leaderboardFile });
const grid = new Map();      // "cx,cz" -> Set<id>
// ---- 内测码猜测限流（2026-12-30 Muse施工，非Opus）----
// 真缺口（探针实证）：此前 ipFails 记录 {n, until:0}，续计数条件
// f.until > now-60000 对 epoch 毫秒恒假，每次错码计数都重置为 1，
// 「错 5 次锁 60 秒」从未触发——同 IP 可无限顺序猜码（未认证并发上限
// 只限同时占的连接数，不限猜测总次数），且记录永不清理、成功不清零。
// 现口径：
//   计数：同 IP（clientIp 口径，TRUST_PROXY 语义与未认证上限一致）在
//     AUTH_FAIL_WINDOW_MS 固定窗口内错码（hello 的 code 缺失/非字符串/
//     不匹配都算；非 hello/畸形 JSON 不算，走 hello 超时）满
//     AUTH_FAIL_MAX 次即锁定；窗口过期计数重置（退避等级保留，见下）。
//   锁定：时长 AUTH_LOCK_MS 起、每次再触发翻倍、封顶 AUTH_LOCK_MAX_MS
//     （默认 1/2/4/8/15 分钟）；触发那次仍回 bad_code 并带 retryAfterMs，
//     锁定期内任何 hello（含正确码）回 code=rate+retryAfterMs 后断开，
//     且不计数、不延长锁定——攻击者无法靠持续敲门把同 NAT 正常玩家
//     无限续锁。rate 不在客户端致命名单，正常玩家慢退避自动重试。
//   清零：正确码（哪怕随后因满员被拒 full）即删除该 IP 全部失败记录
//     与退避等级；开放进入模式不计数。已认证连接不受影响（锁定只拦
//     新 hello，同 IP 已在线玩家照常游玩）。
//   过期/有界：记录在最后活动 AUTH_FAIL_MEMORY_MS 后过期（退避等级
//     随之重置；锁定期内不过期）；注册表上限 10000 条，插入时先清
//     过期、仍超淘汰最旧（与 adminAuthFails/rateBuckets 同口径；被淘汰
//     者下次从零计数，只影响极端多 IP churn 下的限流精度）。
//   计数器：authFailures/authLocks/authRateRejected 进 /health 与
//     /admin/status（只报总数与在册条数，绝不含 IP/内测码）。
const authFails = new Map(); // ip -> {n, windowStart, until, lockLevel, lastAt}
let authFailures = 0, authLocks = 0, authRateRejected = 0;
function authFailRecord(ip, now) { // 取记录并顺带过期；无记录返回 null
  const rec = authFails.get(ip);
  if (!rec) return null;
  if (rec.until <= now && now - rec.lastAt >= AUTH_FAIL_MEMORY_MS) {
    authFails.delete(ip); return null;
  }
  return rec;
}
function recordAuthFailure(ip, now) { // 记一次错码，返回本次锁定的 retryAfterMs（未锁定 0）
  authFailures++;
  let rec = authFailRecord(ip, now);
  if (!rec) {
    if (authFails.size >= 10000) { // 防无界增长：先清过期，仍超淘汰最旧
      for (const [k, v] of authFails)
        if (v.until <= now && now - v.lastAt >= AUTH_FAIL_MEMORY_MS) authFails.delete(k);
      while (authFails.size >= 10000) authFails.delete(authFails.keys().next().value);
    }
    rec = { n: 0, windowStart: now, until: 0, lockLevel: 0, lastAt: now };
    authFails.set(ip, rec);
  }
  if (now - rec.windowStart >= AUTH_FAIL_WINDOW_MS) { rec.n = 0; rec.windowStart = now; }
  rec.n++; rec.lastAt = now;
  if (rec.n < AUTH_FAIL_MAX) return 0;
  const lockMs = Math.min(AUTH_LOCK_MAX_MS, AUTH_LOCK_MS * 2 ** rec.lockLevel);
  rec.lockLevel++; rec.n = 0; rec.windowStart = now; rec.until = now + lockMs;
  authLocks++;
  return lockMs;
}
// ---- 成功进入同 IP 限频（2026-12-30 Muse施工，非Opus）----
// 探针实证：单 IP 顺序 hello 成功/断开循环约 164 次/秒，每次触发全服
// sys 进出广播 + 附近玩家 join/leave（必须送达类），5 个旁观者人均被灌
// 约 32KB/s，500 人在线时约 7MB/s 出站放大；错码限流只管失败、未认证
// 上限只管并发，都不限成功进入速率。现同 IP 令牌桶（默认突发 60、
// 每秒回充 1，见 config.mjs）：只在内测码验明且未满员、即将认证成功时
// 扣令牌，错码/满员不扣（各有自己的拒绝口径）；超限回 code=busy +
// retryAfterMs 后断开，客户端慢退避自动重试，已在线玩家不受影响。
// 注册表上限 10000 条，插入时先清已回满且闲置的、仍超淘汰最旧
// （与 authFails/rateBuckets 同口径；被淘汰者下次从满桶起算，只影响
// 极端多 IP churn 下的限流精度）。
const joinBuckets = new Map(); // ip -> {tokens, at}
function takeJoinToken(ip, now) { // 成功返回 0，超限返回 retryAfterMs
  let r = joinBuckets.get(ip);
  if (!r) {
    if (joinBuckets.size >= 10000) {
      for (const [k, v] of joinBuckets)
        if (now - v.at > JOIN_BURST * JOIN_REFILL_MS + 600000) joinBuckets.delete(k);
      while (joinBuckets.size >= 10000) joinBuckets.delete(joinBuckets.keys().next().value);
    }
    r = { tokens: JOIN_BURST, at: now };
    joinBuckets.set(ip, r);
  }
  r.tokens = Math.min(JOIN_BURST, r.tokens + (now - r.at) / JOIN_REFILL_MS);
  r.at = now;
  if (r.tokens >= 1) { r.tokens -= 1; return 0; }
  return Math.max(1, Math.ceil((1 - r.tokens) * JOIN_REFILL_MS));
}
let nextId = 1;

// ---- 未认证连接计数：只数 WS 已连上但 hello 未成功的连接 ----
// 认证成功立刻释放名额（已认证玩家永不受未认证上限影响，500 人同 IP 在线不受限）；
// 超时/断开/出错也释放。超限只拒新连接（error code=busy，客户端退避重连），
// 不动已认证玩家与已占名额的未认证连接。
const unauthConns = new Set();  // 未认证连接对象集合（兼作优雅关闭时清理名单）
const unauthByIp = new Map();   // ip -> 未认证并发数
let unauthRejected = 0;         // 因超限被拒的连接总数（/health 诊断，不含 IP）
let helloTimeouts = 0;          // hello 超时被断的连接总数（同上）
// 已认证心跳计数（/health 诊断）：探活发出/收到 pong/超时回收僵尸连接数
let heartbeatPings = 0, heartbeatPongs = 0, heartbeatTimeouts = 0;
// 慢消费者背压计数（/health 诊断，不含玩家信息）：可丢弃帧被丢数/慢消费者被断数
let outboundDropped = 0, slowConsumerDrops = 0;
let inboundRateDrops = 0, joinRateRejected = 0; // 入站字节超限断开 / 成功进入限频拒绝总数（/health 诊断）
let httpSlowDrops = 0; // HTTP 请求头超时被断的慢速连接总数（同上）
let httpBackpressureDrops = 0; // HTTP 管线慢读者出站队列超软上限被断总数（同上）
let chatRateDropped = 0, pmRateDropped = 0; // 聊天/私聊超限被丢条数（/health 诊断）
// 运维可观测性（2026-12-30 Muse施工，非Opus）：管理员只读状态端点计数 + 停机排空标记
let adminStatusOk = 0, adminStatusDenied = 0, shutdownRejected = 0;
let shuttingDown = false; // SIGTERM/SIGINT 后置位：healthz 转 503、新升级/hello 拒绝（见文末）
let serverClosed = false; // server.close 回调已到：与 drainWrites 一起决定可否 exit
let logsFlushed = false; // 停机时日志写队列已排空（见 shutdown 的 flushLogs）
const drainWrites = new Set(); // 排空期间已写未刷出的 socket（升级 503、玩家 close 帧）
function maybeExit() { // socket 写出与日志落盘都排空才退出，防 exit 截断在途日志
  if (shuttingDown && serverClosed && drainWrites.size === 0 && logsFlushed) process.exit(0);
}
function trackDrainWrite(socket) { // 防 server.close 回调先于写出刷到内核就 exit 截断响应
  if (!socket || socket.destroyed || socket.writableFinished) return;
  drainWrites.add(socket);
  const done = () => { drainWrites.delete(socket); maybeExit(); };
  socket.once('finish', done); socket.once('close', done);
}
function releaseUnauth(p) { // 幂等：close/error/超时/认证成功多路调用只释放一次
  if (!p.unauthCounted) return; p.unauthCounted = false;
  unauthConns.delete(p);
  const n = (unauthByIp.get(p.ip) || 1) - 1;
  if (n <= 0) unauthByIp.delete(p.ip); else unauthByIp.set(p.ip, n);
}
// 玩家真实 IP：直连取 remoteAddress；TRUST_PROXY 开启（可信反代单跳，如 Caddy）时
// 取 X-Forwarded-For 最后一项——反代把真实 IP 追加在末尾，客户端伪造的前缀不生效。
// 值不是合法 IP 则回退 remoteAddress。端口可直连公网时绝不能开 TRUST_PROXY（可伪造绕过）。
function clientIp(req) {
  const remote = req.socket.remoteAddress || '?';
  if (!TRUST_PROXY) return remote;
  const xff = req.headers['x-forwarded-for'];
  const last = (Array.isArray(xff) ? xff.join(',') : String(xff || ''))
    .split(',').pop().trim();
  return net.isIP(last) ? last : remote;
}

const cellKey = (x, z) => Math.floor(x / CELL) + ',' + Math.floor(z / CELL);
function gridAdd(p) { const k = cellKey(p.x, p.z); p.cell = k; if (!grid.has(k)) grid.set(k, new Set()); grid.get(k).add(p.id); }
function gridRemove(p) { const s = grid.get(p.cell); if (s) { s.delete(p.id); if (!s.size) grid.delete(p.cell); } }
function nearIds(p) {
  const cx = Math.floor(p.x / CELL), cz = Math.floor(p.z / CELL), out = new Set();
  for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
    const s = grid.get((cx + i) + ',' + (cz + j)); if (s) for (const id of s) if (id !== p.id) out.add(id);
  }
  return out;
}
// ---- 协议 v2 瘦身（2026-12-29 Muse施工，非Opus；未上线无存量客户端，不兼容旧 states）----
// 位置条目改数组元组 + 定点取整，昵称只在 welcome/join 发一次：
//   states 下行 {t:'s', p:[[id,x10,y10,z10,ry100,stateCode],...]}
//   welcome.players / join.player: [id,name,x10,y10,z10,ry100,stateCode]
//   pos 上行 {t:'pos', p:[x10,y10,z10,ry100,stateCode]}（旧对象格式仍接受，见 handle）
// 量化精度：坐标 0.1m（最大误差 0.05m，小于人物半径，10Hz+客户端插值下不可见）、
// 朝向 0.01rad≈0.57°。
// 聊天/私聊/举报/管理等低频消息保持可读 JSON 不变（气泡靠 from id，name 保留供 AOI 外显示）。
//
// ---- 载具/状态同步（2026-12-30 Muse施工，非Opus；只做数据层，正式模型等Opus）----
// 状态模式对齐游戏现有字段，不发明新状态：
//   walk 步行（RI=0；JS.m 的 air/vault 是跳跃瞬态，归步行）
//   ride 骑行（RI=1/2/3 或路边车 sb1/sb2）  drive 驾车（RI=4..8 或抢车 RI='ai'）
//   swim 游泳（JS.m==='swim'）  boat 乘船（btOn()）  metro 地铁（mrOn()）
// 车型键对齐 RIDES 现有 key：bike/ebike/moto/car/roadster/coupe/gt/suv，
// 路边车 sb1/sb2（RIDES.sb1/sb2）；抢来的车游戏内无独立 key（RIDES.ai.key 与自有车
// 同名），故 ai0..ai5 = TFK 下标（0轿车 1SUV 2roadster 3coupe 4gt 5suv），以便区分
// 造型与颜色来源。颜色为现有色板索引（含义随车型）：coupe=SPC 六色 0..5；
// ai*=TFC 车流色板 0..10；sb1/sb2=各站点现有车色并集 0..8 / 0..4；其余车型固定
// 车漆只有 0。色板外颜色（如路边停放车色不在 TFC 内）客户端降为 0。
// 打包 stateCode = mode + 8*veh + 136*color（136=8*17 个车型槽）：步行恒 0、
// 骑自行车 9，与旧 modeCode 同为 1 位数字零增量；驾车多 1~3 位数字（见 README 字节账）。
// 旧客户端兼容：只发旧 modeCode 0..3（veh/color 缺失）按原模式处理、车型未知；
// 完全缺状态字段按步行。非法枚举/类型/超长/模式-车型-颜色组合不合法一律降级步行，
// 位置照常接受、不断线、不污染其他玩家。
const MODES = ['walk', 'ride', 'drive', 'swim', 'boat', 'metro', 'pass']; // pass=同车乘客（2027-01-01，与 net.js 同表）
const VEHS = ['', 'bike', 'ebike', 'moto', 'car', 'roadster', 'coupe', 'gt', 'suv',
  'sb1', 'sb2', 'ai0', 'ai1', 'ai2', 'ai3', 'ai4', 'ai5'];
const COLOR_MAX = [0, 0, 0, 0, 0, 0, 5, 0, 0, 8, 4, 10, 10, 10, 10, 10, 10]; // 按 veh 下标
const RIDE_VEHS = new Set([0, 1, 2, 3, 9, 10]);      // 0=旧客户端车型未知
const DRIVE_VEHS = new Set([0, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 16]);
const MAX_STATE = 6 + 8 * 16 + 136 * 10;             // 1494（含 pass），合法打包码上限
const WALK_STATE = { mode: 'walk', veh: 0, color: 0 };
function validState(mode, veh, color) { // 严格校验：枚举/类型/组合/颜色范围
  if (!MODES.includes(mode) || !Number.isInteger(veh) || veh < 0 || veh >= VEHS.length ||
      !Number.isInteger(color) || color < 0 || color > COLOR_MAX[veh]) return null;
  if (mode === 'ride') return RIDE_VEHS.has(veh) ? { mode, veh, color } : null;
  if (mode === 'drive' || mode === 'pass') return DRIVE_VEHS.has(veh) ? { mode, veh, color } : null;
  return veh === 0 && color === 0 ? { mode, veh, color } : null; // walk/swim/boat/metro 无载具
}
function parseStateCode(v) { // 元组打包码；缺失/错类型/超范围/组合不合法 -> 步行
  if (!Number.isInteger(v) || v < 0 || v > MAX_STATE) return { ...WALK_STATE };
  return validState(MODES[v % 8], Math.floor(v / 8) % 17, Math.floor(v / 136)) || { ...WALK_STATE };
}
function parseStateObj(m) { // 对象格式 {mode,veh,color}（工具/调试）；veh 用车型键字符串
  if (typeof m.mode !== 'string' || m.mode.length > 8) return { ...WALK_STATE };
  let veh = 0;
  if (m.veh !== undefined) {
    if (typeof m.veh !== 'string' || m.veh.length > 16) return { ...WALK_STATE };
    veh = VEHS.indexOf(m.veh); if (veh <= 0) return { ...WALK_STATE }; // 未知键/空键不接受
  }
  const color = m.color === undefined ? 0 : m.color;
  return validState(m.mode, veh, color) || { ...WALK_STATE };
}
const packState = p => MODES.indexOf(p.mode) + 8 * p.veh + 136 * p.color;

// ---- 移动合理性校验 anti-cheat-lite（2026-12-30 Muse施工，非Opus）----
// 阈值亲核自游戏现有速度字段（oldcity-v1/src，只读核对，未改游戏代码）：
//   步行 RIDES[0].run=5.2（ride.js）；游泳 JSE.fast=2.4（jump.js）；
//   骑行 RIDES v：bike7.6/ebike11.5/moto16.5，sb1/sb2 同 bike/ebike（streetbike.js 复制），
//     竞速氮气/加速带上限 KYE.nit.top=1.22、KYP.pad.top=1.24（price.js/kyrace.js），取 1.24；
//   驾车 RIDES/fine.js v：car66.7/roadster62.5/coupe83.3/gt79.2/suv52.8，
//     抢车 CJV 轿车55.6/SUV52.8、其余同自有车（carjack.js），ai0..ai5 依次同上；
//   乘船 BOE.v=6 × 加速 BOE.fast=3 => 18（price.js/boat.js）；
//   地铁车厢内位置不动（metro.js 只推行程、到站 mrExit 跳到出口），按步行上限，
//     到站/跳过的大跳走下面的传送令牌。旧客户端 veh=0 车型未知：骑行按 moto、驾车按 coupe 上限。
// 允许速度 = 极速×1.25+1 m/s：余量覆盖 0.1m 量化、100ms 上报节拍抖动、碰撞推出、
// 翻越/漂移等瞬态；长期平均速度仍被令牌桶压在允许速度内。
const RIDE_SPEED = [16.5, 7.6, 11.5, 16.5, 0, 0, 0, 0, 0, 7.6, 11.5]; // 按 veh 下标，veh=0 未知取 moto
const DRIVE_SPEED = [83.3, 0, 0, 0, 66.7, 62.5, 83.3, 79.2, 52.8, 0, 0,
  55.6, 52.8, 62.5, 83.3, 79.2, 52.8];                                 // 按 veh 下标，veh=0 未知取 coupe
function allowedSpeed(st) {
  const base = st.mode === 'ride' ? RIDE_SPEED[st.veh] * 1.24
    : st.mode === 'drive' || st.mode === 'pass' ? DRIVE_SPEED[st.veh]
    : st.mode === 'swim' ? 2.4 : st.mode === 'boat' ? 18 : 5.2; // walk/metro
  return base * 1.25 + 1;
}
// 距离预算令牌桶：预算(米)按允许速度回充、容量=2 秒路程(至少15m，吸收网络停顿后
// 的突发补包)；状态切换取切换前后两状态上限的较大者，上下车/上下船不误伤。
// 合法大跳（舆图106地点传送、进出室内、地铁到站、乘船跳过、送医/回家）走传送令牌：
// 容量4、每3秒回充1（传送动画0.56~4.5秒，teleport.js TPE/TPF，偶发传送不受影响，
// 刷屏传送被限频）。即时传送须同时满足：跳距≥25m、预算未被持续超速耗掉(≥容量一半)、
// 近1.5秒无被拒包——持续超速者预算先耗尽且被拒不断，无法把超速伪装成传送。
// 短跳(<25m，如进出建筑)或预算不足的大跳：同一落点持续上报满1秒后凭传送令牌重同步，
// 避免合法玩家被永久拒之门外；持续超速者落点一直漂移、凑不满1秒稳定期。
// 被拒只丢弃该位置包（不更新位置/状态/朝向、不广播、不断线），与非法状态降级口径一致。
// 只查水平距离：y 已有 -50..500 范围校验，跳跃/坠落/桥面高差不另设限（见 README 限制）。
const MOVE = { budgetSec: 2, minBudget: 15, tpMinDist: 25, tpCapacity: 4,
  tpRefillMs: 3000, rejectLockMs: 1500, resyncMs: 1000, resyncSlack: 3 };
let moveRejected = 0; // 被拒位置包总数（/health 诊断用，不含玩家信息）
function moveCheck(p, x, z, st, now) {
  const cap = Math.max(allowedSpeed(p), allowedSpeed(st)); // p 带上一已接受状态
  const capacity = Math.max(MOVE.minBudget, cap * MOVE.budgetSec);
  const dt = Math.max(0, now - p.moveAt) / 1000; p.moveAt = now;
  p.moveBudget = Math.min(capacity, p.moveBudget + cap * dt);
  p.tpTokens = Math.min(MOVE.tpCapacity, p.tpTokens + dt * 1000 / MOVE.tpRefillMs);
  const dist = Math.hypot(x - p.x, z - p.z);
  if (dist <= p.moveBudget) { p.moveBudget -= dist; p.moveCand = null; return true; }
  if (dist >= MOVE.tpMinDist && p.moveBudget >= capacity / 2 && p.tpTokens >= 1 &&
      now - p.moveRejectAt >= MOVE.rejectLockMs) {
    p.tpTokens -= 1; p.moveBudget = capacity; p.moveCand = null; return true;
  }
  const cand = p.moveCand;
  if (cand && Math.hypot(x - cand.x, z - cand.z) <= MOVE.resyncSlack + cap * (now - cand.at) / 1000) {
    if (now - cand.at >= MOVE.resyncMs && p.tpTokens >= 1) {
      p.tpTokens -= 1; p.moveBudget = capacity; p.moveCand = null; return true;
    }
  } else p.moveCand = { x, z, at: now };
  p.moveRejectAt = now; moveRejected++;
  return false;
}
const q10 = v => Math.round(v * 10), q100 = v => Math.round(v * 100);
const pub = p => [p.id, p.name, q10(p.x), q10(p.y), q10(p.z), q100(p.ry), packState(p), p.look ?? null]; // 尾位 lookCode，老客户端忽略、缺失为 null（旧版形象）
const stateTuple = p => JSON.stringify([p.id, q10(p.x), q10(p.y), q10(p.z), q100(p.ry), packState(p)]);
// 内测码比对：候选与每个码都先 SHA-256 再常量时间比对、逐个比完不提前
// 退出——不泄露码长、不泄露命中第几个码（此前只比同长码且 some() 提前
// 退出）。开放进入模式恒真（限流计数也随之不触发）。
const betaCodeHashes = BETA_CODES.map(k => crypto.createHash('sha256').update(k).digest());
const codeOk = c => {
  if (OPEN_ACCESS) return true;
  if (typeof c !== 'string' || !c) return false;
  const h = crypto.createHash('sha256').update(c).digest();
  let ok = false;
  for (const k of betaCodeHashes) if (crypto.timingSafeEqual(h, k)) ok = true;
  return ok;
};
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
// 私聊/举报目标 id 严格整数（2026-12-30 Muse施工，非Opus）：旧写法
// players.get(m.to | 0) 会把字符串/数组/浮点截断、且 2^32+id 回绕别名到
// 真实玩家（探针实证私聊与举报均可达）；现非正整数一律查无此人。
const playerById = v => (Number.isInteger(v) && v > 0) ? players.get(v) : undefined;

// ---- WebSocket (RFC6455) 最小实现：文本帧/分片/ping/close ----
// 帧层硬化（2026-12-30 Muse施工，非Opus）：未协商任何扩展，RSV 位必须为 0；
// 客户端帧必须掩码；保留 opcode/二进制帧（应用层只收文本）/碎片化或超长控制帧/
// 非最小长度编码/非法 close 码一律回 close 1002（协议错误），二进制回 1003，
// 单帧或碎片重组后超 MAX_PAYLOAD 回 1009，文本或 close 理由非法 UTF-8 回 1007，
// 帧速率超限回 1008。协议错误只断该连接（立即释放名额/下线），不影响其他玩家。
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const MAX_FRAGMENTS = 128;   // 单条碎片消息最多帧数（防空碎片无限堆积；浏览器不会把 4KB 消息碎成这样）
const MAX_FRAMES_PER_SEC = 300; // 合法客户端 pos 10Hz+聊天，应用层上限 30 条/秒，300 为 10 倍余量
const validCloseCode = c => (c >= 1000 && c <= 1014 && c !== 1004 && c !== 1005 && c !== 1006) ||
  (c >= 3000 && c <= 4999); // RFC6455 §7.4：1005/1006/1015 不得出现在帧上，1016-2999 保留
// ---- 握手字段校验（2026-12-30 Muse施工，非Opus；RFC6455 §4.2）----
// 原实现只查 Sec-WebSocket-Key 是否存在：POST、HTTP/1.0、无 Host、Upgrade: h2c、
// Sec-WebSocket-Version: 8、畸形/重复 Key 全部照回 101，无 Key 则静默断开无状态码。
// 现按 RFC 逐项校验，畸形握手在占用未认证名额之前以 HTTP 状态拒绝并关连接：
//   非 GET -> 405(+Allow: GET)；HTTP<1.1 / 无 Host / Upgrade 无 websocket token /
//   Connection 无 upgrade token / Key 非 16 字节 base64 / 子协议 token 畸形 -> 400；
//   Sec-WebSocket-Version 不是 13（含缺失/重复）-> 426 + Sec-WebSocket-Version: 13；
//   配了 ALLOWED_ORIGINS 且 Origin 不在名单（含缺失）-> 403。
// 子协议与扩展一律不协商、不回显（现有客户端不请求子协议；浏览器常 offer
// permessage-deflate，不回 Sec-WebSocket-Extensions 即表示不启用，帧层按未压缩处理，
// 与帧层 RSV 必须为 0 的口径一致）。绝不回显客户端任意头值，拒绝响应无正文。
let handshakeRejected = 0; // 被拒握手总数（/health 诊断，不含来源信息）
const headerTokens = v => String(v || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
const WS_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/; // RFC7230 token（子协议名 ABNF）
function handshakeError(req) {
  const h = req.headers;
  if (req.method !== 'GET')
    return { status: 405, reason: 'Method Not Allowed', headers: { Allow: 'GET' } };
  if (req.httpVersionMajor < 1 || (req.httpVersionMajor === 1 && req.httpVersionMinor < 1))
    return { status: 400, reason: 'Bad Request' }; // RFC6455 要求 HTTP/1.1 或更高
  if (typeof h.host !== 'string' || !h.host.trim() || /[\s,]/.test(h.host))
    return { status: 400, reason: 'Bad Request' }; // HTTP/1.1 必须有单个 Host
  if (!headerTokens(h.upgrade).includes('websocket'))
    return { status: 400, reason: 'Bad Request' };
  if (!headerTokens(h.connection).includes('upgrade'))
    return { status: 400, reason: 'Bad Request' };
  if (String(h['sec-websocket-version'] || '').trim() !== '13')
    return { status: 426, reason: 'Upgrade Required', headers: { 'Sec-WebSocket-Version': '13' } };
  // Key 必须是 base64 编码的 16 字节 nonce：规范形恒 24 字符且以 == 结尾；
  // 重复 Key 头被 Node 以 ", " 拼接，必然过不了此正则。重编码比对防非规范填充位。
  const key = h['sec-websocket-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
      Buffer.from(key, 'base64').length !== 16 ||
      Buffer.from(key, 'base64').toString('base64') !== key)
    return { status: 400, reason: 'Bad Request' };
  const proto = h['sec-websocket-protocol'];
  if (proto !== undefined) {
    const toks = String(proto).split(',').map(t => t.trim());
    if (!toks.length || toks.length > 16 || toks.some(t => t.length > 128 || !WS_TOKEN_RE.test(t)))
      return { status: 400, reason: 'Bad Request' };
  }
  if (ALLOWED_ORIGINS.length && !ALLOWED_ORIGINS.includes(h.origin))
    return { status: 403, reason: 'Forbidden' }; // 名单已规范化；浏览器 Origin 亦为规范形，逐字比对
  return null;
}
function rejectHandshake(socket, e) {
  handshakeRejected++;
  const extra = e.headers ? Object.entries(e.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') : '';
  try { socket.write(`HTTP/1.1 ${e.status} ${e.reason}\r\nConnection: close\r\nContent-Length: 0\r\n${extra}\r\n`);
    socket.end(); } catch {}
  setTimeout(() => socket.destroy(), 1000).unref?.(); // 对方不关也强制回收
}
function wsAccept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return false; } // 防御：正常路径已过 handshakeError
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  return true;
}
function wsSend(socket, text) {
  if (socket.destroyed) return;
  const data = Buffer.from(text), len = data.length;
  let head;
  if (len < 126) { head = Buffer.from([0x81, len]); }
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  socket.write(Buffer.concat([head, data]));
}
function wsFrame(socket, opcode, payload = Buffer.alloc(0)) {
  if (socket.destroyed) return;
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : (() => { const h = Buffer.alloc(4); h[0] = 0x80 | opcode; h[1] = 126; h.writeUInt16BE(len, 2); return h; })();
  socket.write(Buffer.concat([head, payload]));
}

// ---- 业务 ----
// ---- 慢消费者背压（2026-12-30 Muse施工，非Opus）----
// 探针实测（裸 socket 已认证后 pause 不读、只发 ping 保活 + 聊天/进出广播洪水）：
// 内核缓冲填满后 writableLength 线性增长（约 46KB/s）永不回落、连接不被断——
// 原实现只有 states tick 与帧 ping 查 256KB，聊天/系统广播/join/leave/私聊
// 走 send() 无上限。500 人场景放大：全服聊天理论最坏 499 人×1.25 条/s×约430B
// ≈268KB/s 涌入单个慢消费者队列；多个慢消费者各持一份拷贝，聚合无界。
// 两级口径（阈值见 config.mjs，默认软 256KiB 沿用原 states 口径、硬 1MiB）：
//   可丢弃（队列>软上限时丢弃并计数）：states、聊天、系统广播（进出/维护）、
//     帧层 ping/pong——丢了不破坏状态一致性，客户端排空后自动恢复收消息。
//   必须送达（永不静默丢弃）：welcome、join、leave、私聊、error、
//     report_ack/admin_ack、定向 sys（禁言提示）、应用 pong。静默丢 join/leave
//     会留幽灵/缺失玩家、丢私聊无感知，故队列>硬上限时改为断开该慢消费者：
//     destroy + drop（其他玩家收到 leave、名额释放），客户端已有指数退避
//     自动重连，welcome 重同步。单 socket 队列上界 = 硬上限 + 最大单帧，
//     全服上界 = 在线人数 × 硬上限。正常读数据的玩家队列恒近 0，不受影响；
//     短暂卡顿（切网/隧道）先丢聊天保连接，排空即恢复，不轻易断人。
function evictSlow(p) { // 断开慢消费者：幂等；未认证连接同样适用（队列本应近 0，纯防御）
  if (p.slowDropped) return; p.slowDropped = true; slowConsumerDrops++;
  p.closed = true; // 终局标记：此后 handle/onData/send 一律不再处理该连接
  clearTimeout(p.helloTimer); releaseUnauth(p);
  try { p.socket.destroy(); } catch {}
  drop(p); // 已认证：通知附近玩家 leave + 全服 sys、释放名额；未认证为 no-op
}
// 连接终局收尾（2026-12-30 Muse施工，非Opus）：探针实证旧口径只 socket.end()
// 不设终局标记、且踢人/令牌猜测上限两路无 destroy 兜底——原始 TCP 客户端
// 忽略服务器 FIN 半开继续发帧，被踢者仍可全服广播聊天、跨格 pos 造 join
// 幽灵且 2 秒后仍可发；错码/hello 超时后同连接补发正确 hello 也会被处理
// （welcome 写已 end 的 socket 触发 error 才被动清理，期间已广播进入）。
// 现所有终局路径（hello 拒绝/超时、踢人、管理员令牌猜测上限）统一：
// 先置 closed（handle/onData/send 入口拦截，半开帧一律不处理）→ 释放
// 未认证名额 → end() 让已写出的 error 帧刷出 → 1 秒后 destroy 强制回收
// 不回 FIN 的半开连接。幂等：重复调用只收尾一次。
function closeConn(p) {
  if (p.closed) return; p.closed = true;
  clearTimeout(p.helloTimer); releaseUnauth(p);
  try { p.socket.end(); } catch {}
  setTimeout(() => { try { p.socket.destroy(); } catch {} }, 1000).unref?.();
}
function send(p, obj) { // 必须送达路径：不丢弃，超硬上限断人
  if (p.closed || p.socket.destroyed || p.slowDropped) return;
  if (p.socket.writableLength > OUTBOUND_HARD) return evictSlow(p);
  wsSend(p.socket, JSON.stringify(obj));
}
function broadcastChat(obj) { // 可丢弃路径：聊天/系统广播，超软上限对该玩家丢弃
  const s = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.closed || p.socket.destroyed || p.slowDropped) continue;
    if (p.socket.writableLength > OUTBOUND_SOFT) { outboundDropped++; continue; }
    wsSend(p.socket, s);
  }
}

// 每人最近发言环（举报上下文用；只存过滤后文本，私聊仅在举报者是收件人时才进上下文，防泄露第三方私聊）
function recordRecent(p, kind, text, toId) {
  p.recent.push({ ts: Date.now(), kind, text, ...(toId ? { toId } : {}) });
  if (p.recent.length > 10) p.recent.splice(0, p.recent.length - 10);
}
const isMuted = p => (muteRegistry.get(p.name)?.until || 0) > Date.now();
function muteNotice(p) { // 禁言提示只发本人且限频，防刷屏
  const now = Date.now();
  if (now - (p.lastMuteNotice || 0) < 5000) return; p.lastMuteNotice = now;
  const mins = Math.max(1, Math.ceil(((muteRegistry.get(p.name)?.until || now) - now) / 60000));
  send(p, { t: 'sys', text: `你已被禁言，约 ${mins} 分钟后解除` });
}
function handleReport(p, targetRef, reasonRaw) {
  const now = Date.now();
  const ack = (ok, code) => send(p, { t: 'report_ack', ok, ...(code ? { code } : {}) });
  const target = typeof targetRef === 'number' ? playerById(targetRef)
    : typeof targetRef === 'string'
      ? [...players.values()].find(q => q.name === targetRef) : undefined;
  if (!target) return ack(false, 'target_not_found');
  if (target.id === p.id) return ack(false, 'self_report');
  if (now - p.lastReport < REPORT_GAP_MS) return ack(false, 'rate'); // 防刷：同一举报者限频
  p.lastReport = now;
  // 举报理由与聊天正文同清洗口径（2026-12-30 Muse施工，非Opus）：探针
  // 实证旧口径只剥 C0，双向/零宽/DEL/C1/行段分隔/标签符原样入库进管理
  // 队列与举报日志（管理员查看可视觉倒置伪造），纯不可见照存、Zalgo 不
  // 封顶、slice(120) 劈代理对。现先 cleanChatText 再敏感词打码，与正文
  // 一致；纯不可见/非字符串理由清洗为空串（空理由本就允许，照常受理）。
  const reason = filterText(cleanChatText(reasonRaw)).text;
  const entry = { ts: now, reporter: { id: p.id, name: p.name },
    target: { id: target.id, name: target.name }, reason,
    context: target.recent.filter(r => r.kind === 'chat' || r.toId === p.id) };
  pruneExpired(now); // 队列只留保留窗口内（默认30天），与重启恢复口径一致
  reports.push(entry); if (reports.length > REPORTS_MAX) reports.splice(0, reports.length - REPORTS_MAX);
  appendLog(REPORT_LOG_FILE, { kind: 'report', ...entry }); // kind 供与聊天日志同文件混写时区分
  ack(true); // 不通知被举报者，防报复/对质
}
function handleAdmin(p, m) {
  const ack = (ok, code, extra = {}) => send(p, { t: 'admin_ack', ok, action: m.action, ...(code ? { code } : {}), ...extra });
  if (!ADMIN_TOKEN) return ack(false, 'admin_disabled');
  if (!tokenOk(m.token)) { // 令牌错误限次，防在线猜测
    p.adminFails = (p.adminFails || 0) + 1; ack(false, 'bad_token');
    if (p.adminFails >= 5) { drop(p); closeConn(p); } // 终局：下线+半开帧拦截+强制回收（见 closeConn）
    return;
  }
  if (m.action === 'reports') { pruneExpired(Date.now());
    return ack(true, null, { reports: reports.slice(-50) }); }
  if (m.action === 'actions') { pruneExpired(Date.now()); // 处置记录（含重启恢复的）
    return ack(true, null, { actions: adminActions.slice(-50) }); }
  const target = [...players.values()].find(q => q.name === m.name);
  if (m.action === 'mute') {
    const name = typeof m.name === 'string' ? m.name : '';
    if (!validStateName(name)) return ack(false, 'bad_name'); // 昵称上限64，防注册表/快照无界
    const minutes = Math.min(10080, Math.max(1, +(m.minutes) || 10)); // 1分钟~7天
    pruneExpired(Date.now());
    if (!muteRegistry.has(name) && muteRegistry.size >= MUTE_MAX)
      return ack(false, 'mute_registry_full');
    const now = Date.now();
    const entry = { until: now + minutes * 60000, mutedAt: now, minutes };
    muteRegistry.set(name, entry);
    // 同步到同基名在线连接（预置的后缀/大小写变体连接，见 hello 继承口径），
    // 防禁言前先开第二连接、禁言后切换发言；注册表满时只同步已在册者。
    for (const q of players.values())
      if (q.name !== name && q.baseKey === nameKey(name) &&
          (muteRegistry.has(q.name) || muteRegistry.size < MUTE_MAX)) {
        muteRegistry.set(q.name, { ...entry });
        send(q, { t: 'sys', text: `你已被管理员禁言 ${minutes} 分钟` });
      }
    const persisted = recordAdminAction({ ts: now, action: 'mute', name, minutes, online: !!target });
    if (target) send(target, { t: 'sys', text: `你已被管理员禁言 ${minutes} 分钟` });
    return ack(true, null, { name, minutes, online: !!target, persisted });
  }
  if (m.action === 'unmute') {
    if (!validStateName(m.name)) return ack(false, 'bad_name');
    let had = muteRegistry.delete(m.name);
    // 解基名连带解同基名在线连接的复制禁言（与 mute 同步口径对称）；
    // 解具体后缀名只解该名。离线复制条目留待到期或按该名解禁。
    for (const q of players.values())
      if (q.name !== m.name && q.baseKey === nameKey(m.name) && muteRegistry.delete(q.name)) {
        had = true; send(q, { t: 'sys', text: '你的禁言已被解除' });
      }
    const persisted = recordAdminAction({ ts: Date.now(), action: 'unmute', name: m.name, wasMuted: had });
    if (target && had) send(target, { t: 'sys', text: '你的禁言已被解除' });
    return ack(true, null, { name: m.name, wasMuted: had, persisted });
  }
  if (m.action === 'lb_remove') { // 排行榜处置：按昵称基名删单榜或全部（刷榜清理）
    if (!validStateName(m.name)) return ack(false, 'bad_name');
    // board 给了就必须是真榜名：探针实证旧口径非字符串 board 被当作未给
    // 而删全部榜、拼错榜名回 ok+removed:0 误导管理员以为已处置
    if (m.board !== undefined && (typeof m.board !== 'string' || !leaderboard.boards.has(m.board)))
      return ack(false, 'bad_board');
    // 昵称按 hello 同口径规范化（NFKC/折叠空白/敏感词打码/截断）再取等价
    // 键：全角拼写、首尾空格曾 removed:0 删不掉榜上条目（探针实证）
    const lbName = truncateName(filterText(cleanName(m.name)).text, NAME_MAX);
    const removed = leaderboard.remove(nameKey(lbName), m.board);
    const persisted = recordAdminAction({ ts: Date.now(), action: 'lb_remove', name: lbName, removed });
    return ack(true, null, { name: lbName, removed, persisted });
  }
  if (m.action === 'kick') {
    if (!target) return ack(false, 'target_not_found');
    const persisted = recordAdminAction({ ts: Date.now(), action: 'kick', name: target.name, online: true });
    send(target, { t: 'error', code: 'kicked', text: '你已被管理员请离服务器' });
    ack(true, null, { name: target.name, persisted });
    drop(target); closeConn(target); // 终局：被踢者半开继续发帧不再广播（见 closeConn）
    return;
  }
  ack(false, 'unknown_action');
}

function handle(p, msg) {
  if (shuttingDown) return; // 停机排空中：在途消息不再处理（不广播、不新认证），连接随即关闭
  if (p.closed || p.gone) return; // 终局/已下线连接半开补发的帧一律不处理（见 closeConn）
  const now = Date.now(); p.lastSeen = now;
  p.bucket = p.bucket.filter(t => now - t < 1000); p.bucket.push(now);
  if (p.bucket.length > MSG_PER_SEC) return; // 超频丢弃
  let m; try { m = JSON.parse(msg); } catch { return; }
  if (!m || typeof m.t !== 'string') return;

  if (!p.authed) {
    if (m.t !== 'hello' && m.t !== 'register' && m.t !== 'login' || p.busy) return;
    const ip = p.ip, f = OPEN_ACCESS ? null : authFailRecord(ip, now);
    if (f && f.until > now) { // 锁定期内一律拒绝且不延长锁定（见 authFails 注释）
      authRateRejected++;
      send(p, { t: 'error', code: 'rate', retryAfterMs: f.until - now,
        text: '尝试太频繁，稍后再试' }); return closeConn(p);
    }
    if (!codeOk(m.code)) {
      const lockMs = recordAuthFailure(ip, now);
      send(p, { t: 'error', code: 'bad_code',
        ...(lockMs ? { retryAfterMs: lockMs } : {}), text: '内测码不对' });
      return closeConn(p);
    }
    authFails.delete(ip); // 正确码清零失败计数与退避等级（满员被拒也清，码已验明）
    if (m.t === 'register') return handleRegister(p, m); // 只建账号，不上线
    if (m.t === 'login') return handleLogin(p, m); // 换设备：拿密码换凭证，也不上线
    if (players.size >= MAX_PLAYERS) { send(p, { t: 'error', code: 'full', text: '服务器满员' }); return closeConn(p); }
    const joinWait = takeJoinToken(ip, now); // 成功进入限频（防进出 churn 广播放大，见 joinBuckets 注释）
    if (joinWait) { joinRateRejected++;
      send(p, { t: 'error', code: 'busy', retryAfterMs: joinWait, text: '进入太频繁，稍后自动重试' });
      return closeConn(p); }
    // 昵称清洗（NFKC/剥不可见与双向符，见 cleanName）后过敏感词；打码可能
    // 膨胀（单字敏感词打成 **），故打码后再截断一次。去重/保留名见 assignName。
    let baseName = truncateName(filterText(cleanName(m.name)).text, NAME_MAX) || DEFAULT_NAME;
    const id = helloAccount(m, baseName, ip);
    if (id.code) return refuse(p, id);
    p.authed = true; clearTimeout(p.helloTimer); releaseUnauth(p); // 认证成功释放未认证名额
    p.me = id.account;
    if (p.me) { baseName = p.me.name;
      const old = sessionOf(p.me.uid); // 同一个账号又上线（断线没收干净、另开一页）：旧连接让位，不变成「名字-2」
      if (old) { send(old, { t: 'error', code: 'replaced', text: ERROR_TEXT.replaced }); drop(old); closeConn(old); } }
    p.name = assignName(baseName); p.baseKey = nameKey(baseName); p.baseName = baseName;
    // 同名变体（大小写/全角/零宽/后缀）继承禁言：按等价键查注册表最长一条
    // 复制到最终昵称，防原名在线时第二连接拿后缀、或原名离线后换大小写重连
    // 绕禁言；管理员仍可按最终昵称单独解禁（解基名不连带解已复制的后缀名）。
    { const key = nameKey(baseName); let inherit = null;
      for (const [n, mu] of muteRegistry)
        if (mu.until > now && nameKey(n) === key && (!inherit || mu.until > inherit.until)) inherit = mu;
      if (inherit && (muteRegistry.get(p.name)?.until || 0) < inherit.until)
        muteRegistry.set(p.name, { ...inherit }); }
    p.x = num(m.x, -12000, 12000) ? m.x : 0; p.y = num(m.y, -50, 500) ? m.y : 0;
    p.z = num(m.z, -12000, 12000) ? m.z : 0; p.ry = num(m.ry, -7, 7) ? m.ry : 0;
    // hello 可带 st 打包码或 mode/veh/color；旧客户端不带 -> 步行，非法 -> 步行
    let hs = m.st !== undefined ? parseStateCode(m.st) : parseStateObj(m);
    if (hs.mode === 'pass') hs = { ...WALK_STATE }; // 乘客状态只能由服务器座位表产生，客户端自报一律步行
    p.mode = hs.mode; p.veh = hs.veh; p.color = hs.color;
    p.look = validLook(m.look); p.lookAt = 0; // 定制形象打包码（老客户端缺字段 -> null）
    // 移动校验以 hello 位置为锚点：预算与传送令牌满额起步
    p.moveBudget = Math.max(MOVE.minBudget, allowedSpeed(hs) * MOVE.budgetSec);
    p.tpTokens = MOVE.tpCapacity; p.moveAt = now; p.moveRejectAt = 0; p.moveCand = null;
    p.rate = rateBucketFor(nameKey(baseName), now); // 按基名等价键取桶：重连同名/大小写变体/后缀连接共用，不重置
    players.set(p.id, p); gridAdd(p);
    const near = [...nearIds(p)].map(id => pub(players.get(id)));
    p.seen = new Set(near.map(q => q[0]));
    if (p.mode === 'drive') party.onPos(p); // 进城就在开车：先登记共享车，welcome 才带得上
    send(p, { t: 'welcome', id: p.id, name: p.name, online: players.size, players: near, cars: party.carsNear(p),
      ...(p.me ? { proto: PROTO, account: { name: p.me.name, uid: p.me.uid, ...(id.key ? { key: id.key } : {}) }, cloud: cloudView(p.me) } : {}) });
    if (p.closed || p.gone) return; // welcome 触发慢消费者断开：不再给附近玩家加幽灵 seen/join
    mahjong.rejoin(p); // 麻将断线重连回座（同账号接管席位还给本人）
    party.rejoinDdz(p); // 斗地主断线重连回座（同 uid 换绑新会话）
    if (p.me) { const changed = friends.arrive(p.me, p.id, m.friends);
      sendFriends(p.me); changed.forEach(sendFriends); tellFriends(p.me, true); }
    for (const id of p.seen) { if (p.closed || p.gone) return;
      const q = players.get(id);
      if (q && !q.closed && !q.gone) { q.seen.add(p.id); send(q, { t: 'join', player: pub(p) }); } }
    broadcastChat({ t: 'sys', online: players.size, text: `${p.name} 进入了洛阳（在线 ${players.size}）` });
    return;
  }

  if (m.t === 'pos') {
    // 元组 p:[x10,y10,z10,ry100,stateCode]；旧对象格式 {x,y,z,ry,mode,veh,color} 仍接受
    // 状态非法/缺失/超长只降级步行（位置照常接受、不断线），不保留上一状态防假冒载具
    let x, y, z, ry, st;
    if (Array.isArray(m.p)) {
      if (m.p.length < 3 || !m.p.slice(0, 3).every(v => Number.isInteger(v))) return;
      [x, y, z] = [m.p[0] / 10, m.p[1] / 10, m.p[2] / 10];
      ry = Number.isInteger(m.p[3]) ? m.p[3] / 100 : undefined;
      st = m.p.length === 5 ? parseStateCode(m.p[4]) : { ...WALK_STATE }; // 缺字段/超长元组 -> 步行
    } else { x = m.x; y = m.y; z = m.z; ry = m.ry; st = parseStateObj(m); }
    if (st.mode === 'pass') st = { ...WALK_STATE }; // 同上，防自报乘客借驾车速度上限
    if (!num(x, -12000, 12000) || !num(z, -12000, 12000) || !num(y, -50, 500)) return;
    if (party.isPassenger(p)) { // 乘客位置由服务器按驾驶员车辆算，上报坐标不采用（防乘客瞬移）
      const r = party.riding.get(p.id), d = players.get(r.driver);
      if (d) party.syncPassenger(p, d, r.seat);
    } else {
      if (!moveCheck(p, x, z, st, now)) return; // 超速/刷传送：丢弃该包，不断线，广播不见被拒位置
      p.x = x; p.y = y; p.z = z; if (num(ry, -7, 7)) p.ry = ry;
      p.mode = st.mode; p.veh = st.veh; p.color = st.color;
      p.dirty = true;
      party.onPos(p); // 驾驶员动了同步乘客；驾驶员下车请乘客下车
    }
    const k = cellKey(p.x, p.z);
    if (k !== p.cell) { gridRemove(p); gridAdd(p); refreshSeen(p); party.syncCars(p); } // 跨格补发附近共享车
  } else if (m.t === 'chat') {
    const raw = cleanChatText(m.text); // 剥双向/零宽等不可见字符，纯不可见返回空（见 cleanChatText）
    if (!raw) return;
    const rep = raw.match(/^\/report\s+(\S+)(?:\s+(.*))?$/); // /report 昵称 理由（不广播、不占聊天限流）
    if (rep) return handleReport(p, rep[1], rep[2] || '');
    if (isMuted(p)) return muteNotice(p);
    const waitChat = takeToken(p.rate.chat, CHAT_BURST, CHAT_REFILL_MS, now);
    if (waitChat) { chatRateDropped++; return rateNotice(p, 'chat', waitChat, now); }
    const { text, hit } = filterText(raw);
    if (hit && SENSITIVE_MODE === 'reject')
      return send(p, { t: 'sys', text: '消息含敏感词，未发送' }); // 已占令牌，防试探刷
    recordRecent(p, 'chat', text);
    appendLog(CHAT_LOG_FILE, { ts: now, kind: 'chat', fromId: p.id, fromName: p.name, text, filtered: hit });
    broadcastChat({ t: 'chat', from: p.id, name: p.name, text, bubble: true }); // 全服聊天+头顶气泡
  } else if (m.t === 'pm') {
    const raw = cleanChatText(m.text); // 与全局聊天同清洗口径
    const toUid = m.toUid === undefined ? '' : parseUid(m.toUid); // 好友按 UID 发，对方重连过也不会发错人；to=会话 id 是老写法
    const to = m.toUid === undefined ? playerById(m.to) : sessionOf(toUid);
    if (!raw || !to && !toUid) return;
    if (isMuted(p)) return muteNotice(p);
    const waitPm = takeToken(p.rate.pm, PM_BURST, PM_REFILL_MS, now);
    if (waitPm) { pmRateDropped++; return rateNotice(p, 'pm', waitPm, now); }
    const no = !to ? 'offline' : p.me && to.me && friends.isBlocked(p.me, to.me) ? 'blocked' : '';
    if (no) return send(p, { t: 'pm_fail', code: no, uid: toUid || to.me.uid });
    const { text, hit } = filterText(raw); // 私聊同样过滤
    if (hit && SENSITIVE_MODE === 'reject')
      return send(p, { t: 'sys', text: '消息含敏感词，未发送' }); // 已占令牌，防试探刷
    recordRecent(p, 'pm', text, to.id);
    appendLog(CHAT_LOG_FILE, { ts: now, kind: 'pm', fromId: p.id, fromName: p.name, toId: to.id, toName: to.name, text, filtered: hit });
    send(to, { t: 'pm', from: p.id, name: p.name, text, bubble: false }); // 私聊不上气泡
    send(p, { t: 'pm', from: p.id, name: p.name, text, bubble: false, echo: true, toName: to.name }); // 回显带上发给谁
  } else if (m.t === 'report') {
    handleReport(p, typeof m.targetId === 'number' ? m.targetId : m.targetName, m.reason);
  } else if (m.t === 'admin') {
    handleAdmin(p, m);
  } else if (m.t === 'lb_submit') { // 排行榜上报：昵称取连接基名，客户端传的名字一律不认
    send(p, { t: 'lb_ack', ...leaderboard.submit({ key: p.baseKey, name: p.baseName,
      board: m.board, value: m.value, meta: m.meta, source: m.source, optIn: m.optIn }) });
  } else if (m.t === 'lb_query') {
    send(p, { t: 'lb_result', ...leaderboard.query({ key: p.baseKey,
      board: m.board, period: m.period, limit: m.limit }) });
  } else if (m.t === 'lb_privacy') { // optIn=false 立即删全部榜单条目并拒绝后续上报
    if (typeof m.optIn !== 'boolean') send(p, { t: 'lb_ack', ok: false, code: 'bad_opt_in' });
    else send(p, { t: 'lb_ack', ...leaderboard.setPrivacy(p.baseKey, m.optIn) });

  } else if (m.t === 'intimacy') {
    // 亲密值协议：{t:'intimacy',action,toId|toName,...} 回 intimacy_ack，通知对方 intimacy 事件
    const { id: other, q: target } = bondTarget(m), me = bondId(p);
    const dist = target ? Math.hypot(p.x-target.x, p.z-target.z) : Infinity;
    let r;
    switch (m.action) {
      case 'list': r = { ok:true, pairs: intimacy.listPairs(me).map(x => bondView(x, me)) }; break;
      case 'request': r = other ? intimacy.requestPair(me, other) : {ok:false,reason:'no-target'}; break;
      case 'accept': r = other ? intimacy.acceptPair(me, other) : {ok:false,reason:'no-target'}; break;
      case 'decline': r = other ? intimacy.declinePair(me, other) : {ok:false,reason:'no-target'}; break;
      case 'event': // 一起活动记分：双方在线且50m内，服务端生成幂等id防客户端刷
        r = (target && dist <= 50) ? intimacy.award(me, other, m.source || 'co_activity', 'srv-'+Date.now()+'-'+p.id+'-'+target.id) : {ok:false,reason:'too-far-or-offline'};
        break;
      case 'title_propose': r = other ? intimacy.proposeTitle(me, other, m.title, {bothPresent: !!target && dist <= 10}) : {ok:false,reason:'no-target'}; break;
      case 'title_accept': r = other ? intimacy.acceptTitle(me, other) : {ok:false,reason:'no-target'}; break;
      case 'title_decline': r = other ? intimacy.declineTitle(me, other) : {ok:false,reason:'no-target'}; break;
      case 'action_request': r = other ? intimacy.requestAction(me, other, m.actionId, {distanceM: dist}) : {ok:false,reason:'no-target'}; break;
      case 'action_respond': r = other ? intimacy.respondAction(me, other, !!m.accept) : {ok:false,reason:'no-target'}; break;
      case 'action_cancel': r = other ? intimacy.cancelAction(me, other) : {ok:false,reason:'no-target'}; break;
      case 'dissolve_title': r = other ? intimacy.dissolveTitle(me, other) : {ok:false,reason:'no-target'}; break;
      case 'dissolve': r = other ? intimacy.dissolve(me, other) : {ok:false,reason:'no-target'}; break;
      case 'block': r = other ? intimacy.block(me, other) : {ok:false,reason:'no-target'}; break;
      case 'unblock': r = other ? intimacy.unblock(me, other) : {ok:false,reason:'no-target'}; break;
      default: r = { ok:false, reason:'bad-action' };
    }
    if (r.ok && (m.action === 'block' || m.action === 'unblock') && p.me && accounts.get(other)) { // 拉黑记进账号：好友一并断掉，重启后还认
      const who = accounts.get(other); friends[m.action](p.me, who); sendFriends(p.me); sendFriends(who); }
    const seen = id => r.pair ? { ...r, pair: bondView(r.pair, id) } : r;
    send(p, { t:'intimacy_ack', action:m.action, ...seen(me) });
    if (target && target.id !== p.id && m.action !== 'list')
      send(target, { t:'intimacy', action:m.action, from:p.id, name:p.name, result:seen(other) });
  } else if (m.t === 'friend') {
    handleFriend(p, m); // {t:'friend',action:'add'|'accept'|'decline'|'remove',who:UID 或名字}
  } else if (m.t === 'cloud_put' || m.t === 'cloud_get') {
    handleCloud(p, m, now);
  } else if (m.t === 'password') {
    handlePassword(p, m);
  } else if (m.t === 'look') { // 定制形象变化：校验范围+限频，只同步外观，广播给附近玩家
    const code = validLook(m.code);
    if (code !== null && code !== p.look && now - (p.lookAt || 0) >= 250) {
      p.look = code; p.lookAt = now;
      for (const id of p.seen) { const q = players.get(id); if (q && !q.closed && !q.gone) send(q, { t: 'look', id: p.id, code }); }
    }
  } else if (m.t.startsWith('ride_') || m.t.startsWith('game_') || m.t.startsWith('car_')) party.handle(p, m);
  else if (m.t.startsWith('mj_')) mahjong.handle(p, m);
  else if (m.t === 'ping') send(p, { t: 'pong', ts: m.ts });
}
function refreshSeen(p) {
  const near = nearIds(p);
  for (const id of near) if (!p.seen.has(id)) {
    if (p.closed || p.gone) return; // send 触发慢消费者断开后不再加幽灵 seen/join（见下）
    p.seen.add(id); const q = players.get(id);
    if (q) { send(p, { t: 'join', player: pub(q) });
      // send(p,join) 可能因 p 队列超硬上限 evictSlow(p)+drop(p)：此时 q.seen
      // 尚未含 p.id，旧口径仍会 q.seen.add(p.id) 并发 join，幽灵成员表残留
      // 到 q 下次跨格才清。现终局后立即停，不加 seen、不发 join。
      if (p.closed || p.gone) return;
      if (!q.closed && !q.gone && !q.seen.has(p.id)) { q.seen.add(p.id); send(q, { t: 'join', player: pub(p) }); } }
  }
  for (const id of [...p.seen]) if (!near.has(id)) {
    p.seen.delete(id); send(p, { t: 'leave', id });
    const q = players.get(id); if (q && q.seen.delete(p.id)) send(q, { t: 'leave', id: p.id });
  }
}
function drop(p) {
  if (!p.authed || p.gone) return; p.gone = true;
  party.drop(p); mahjong.drop(p); // 乘客腾座 / 对局判负 / 麻将断线 AI 接管（须在删 players 前通知对方）
  gridRemove(p); players.delete(p.id);
  if (p.me) { friends.leave(p.me, p.id); tellFriends(p.me, false); }
  // 快照迭代：send(leave) 触发对方慢消费者断开会嵌套 drop 并改 p.seen，
  // 快照保证每个成员的 seen 清理都执行到（已终局者 send 自动跳过）
  for (const id of [...p.seen]) { const q = players.get(id); if (q) { q.seen.delete(p.id); send(q, { t: 'leave', id: p.id }); } }
  p.seen.clear();
  broadcastChat({ t: 'sys', online: players.size, text: `${p.name} 离开了洛阳（在线 ${players.size}）` });
}

// 10Hz：把每个玩家附近脏位置合并成一包下发（协议 v2 元组，见上）
// 每条目每 tick 只序列化一次，按收件人 seen 拼接，避免同一条目重复 stringify 数百次
setInterval(() => {
  party.tick(Date.now()); // 空共享车过期清理（规则见 party.mjs）
  const dirty = [...players.values()].filter(p => p.dirty);
  if (!dirty.length) return;
  for (const q of dirty) q._tuple = stateTuple(q);
  for (const p of players.values()) {
    if (p.closed || p.socket.destroyed || p.slowDropped) continue;
    if (p.socket.writableLength > OUTBOUND_SOFT) { outboundDropped++; continue; } // 背压：跳过本帧位置（可丢弃）
    let body = '';
    for (const q of dirty) if (q.id !== p.id && p.seen.has(q.id)) body += (body ? ',' : '') + q._tuple;
    if (body) wsSend(p.socket, '{"t":"s","p":[' + body + ']}');
  }
  for (const p of dirty) p.dirty = false;
}, TICK_MS);

// ---- 管理员只读状态端点 GET /admin/status（2026-12-30 Muse施工，非Opus）----
// 此前运维查详细状态只有两条路：无鉴权 /health（靠反代拦截，误配即裸奔）或
// 以玩家身份进游戏发 admin 消息（占名额、触发全服进出广播、还要内测码）。
// 本端点只读聚合指标，供本机 curl/监控脚本轮询：
//   鉴权：仅 Authorization: Bearer <ADMIN_TOKEN> 头（常量时间比对 tokenOk）；
//     不接受 ?token= 查询串（会进访问日志/浏览器历史/截图）；未设 ADMIN_TOKEN
//     时整体禁用回 404（与未知路径无区别，不广告端点存在）；错令牌回 401 通用
//     错误不区分原因；同 IP 60 秒内错 10 次后回 429 锁定至窗口结束（防在线猜
//     测，成功鉴权清计数；IP 口径同 clientIp，TRUST_PROXY 语义一致）。
//   内容：仅聚合计数/量规/配置摘要/进程内存，绝不含内测码、令牌、日志文件
//     路径、玩家昵称/IP、聊天/私聊内容、举报内容（举报只报条数）。
//   Caddy 示例默认仍对外拦截 /admin/*（纵深防御）；是否放行由主人部署时决定，
//     放行后仍有令牌+限次两层。
const adminAuthFails = new Map(); // ip -> {n, windowStart}
const ADMIN_AUTH_MAX_FAILS = 10, ADMIN_AUTH_WINDOW_MS = 60000;
function adminStatusPayload() {
  const now = Date.now();
  pruneExpired(now); // 顺带回收过期禁言/举报/处置记录
  const playersByMode = {}; for (const m of MODES) playersByMode[m] = 0;
  let outboundQueued = 0, outboundQueuedMax = 0;
  for (const p of players.values()) { playersByMode[p.mode]++;
    outboundQueued += p.socket.writableLength;
    outboundQueuedMax = Math.max(outboundQueuedMax, p.socket.writableLength); }
  const mem = process.memoryUsage();
  return { ok: true, version: SERVER_VERSION, deployMode: CFG.deployMode,
    startedAt: new Date(STARTED_AT).toISOString(),
    uptimeSec: Math.floor((now - STARTED_AT) / 1000), shuttingDown,
    online: players.size, max: MAX_PLAYERS, unauth: unauthConns.size,
    playersByMode, gridCells: grid.size, reports: reports.length,
    mutedActive: muteRegistry.size, adminActions: adminActions.length,
    rateBuckets: rateBuckets.size, authFailEntries: authFails.size,
    leaderboard: { file: !!CFG.leaderboardFile, ...leaderboard.stats,
      entries: [...leaderboard.boards.values()].reduce((s, b) => s + b.size, 0) },
    accounts: { count: accounts.size, online: friends.sessions.size, file: !!accounts.store.file, ...accounts.stats },
    cloud: { file: !!cloud.store.dir, bytes: cloud.store.total, corrupt: cloud.store.corrupt || 0, ...cloud.stats },
    outboundQueued, outboundQueuedMax,
    counters: { moveRejected, unauthRejected, helloTimeouts, handshakeRejected,
      authFailures, authLocks, authRateRejected,
      heartbeatPings, heartbeatPongs, heartbeatTimeouts, outboundDropped,
      slowConsumerDrops, chatRateDropped, pmRateDropped,
      inboundRateDrops, joinRateRejected, httpSlowDrops, httpBackpressureDrops,
      adminStatusOk, adminStatusDenied, shutdownRejected,
      logWritten, logDropped, logWriteErrors, logRotations,
      stateRestoredMutes, stateRestoredReports, stateCorrupt,
      stateExpiredDropped, stateSaves, stateSaveErrors },
    config: { sensitiveWords: SENSITIVE_WORDS.length, sensitiveMode: SENSITIVE_MODE,
      chatLog: !!CHAT_LOG_FILE, reportLog: !!REPORT_LOG_FILE,
      stateFile: !!STATE_FILE, stateRetentionDays: CFG.stateRetentionDays,
      logMaxBytes: LOG_MAX_BYTES, logMaxFiles: LOG_MAX_FILES, trustProxy: TRUST_PROXY,
      allowedOrigins: ALLOWED_ORIGINS.length, helloTimeoutMs: HELLO_TIMEOUT_MS,
      maxUnauthPerIp: MAX_UNAUTH_PER_IP, maxUnauthTotal: MAX_UNAUTH_TOTAL,
      authFailMax: AUTH_FAIL_MAX, authFailWindowMs: AUTH_FAIL_WINDOW_MS,
      authLockMs: AUTH_LOCK_MS, authLockMaxMs: AUTH_LOCK_MAX_MS,
      heartbeatTimeoutMs: HEARTBEAT_TIMEOUT_MS, heartbeatPingMs: HEARTBEAT_PING_MS,
      outboundSoftBytes: OUTBOUND_SOFT, outboundHardBytes: OUTBOUND_HARD,
      chatBurst: CHAT_BURST, chatRefillMs: CHAT_REFILL_MS,
      pmBurst: PM_BURST, pmRefillMs: PM_REFILL_MS,
      inboundBurstBytes: INBOUND_BURST, inboundRefillBytesPerSec: INBOUND_REFILL,
      joinRateBurst: JOIN_BURST, joinRateRefillMs: JOIN_REFILL_MS,
      httpHeadersTimeoutMs: HTTP_HEADERS_TIMEOUT_MS,
      maxConnections: MAX_PLAYERS + MAX_UNAUTH_TOTAL + 256 },
    memory: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external } };
}
function handleAdminStatus(req, res) {
  const json = (status, obj, extra = {}) => { res.writeHead(status,
    { 'content-type': 'application/json', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', ...extra }); res.end(JSON.stringify(obj)); };
  if (!ADMIN_TOKEN) { res.writeHead(404, { 'content-length': '0' }); return res.end(); } // 未设令牌禁用
  const ip = clientIp(req), now = Date.now();
  const rec = adminAuthFails.get(ip);
  if (rec && now - rec.windowStart < ADMIN_AUTH_WINDOW_MS && rec.n >= ADMIN_AUTH_MAX_FAILS) {
    adminStatusDenied++;
    return json(429, { ok: false, error: 'rate_limited' },
      { 'retry-after': String(Math.max(1, Math.ceil((rec.windowStart + ADMIN_AUTH_WINDOW_MS - now) / 1000))) });
  }
  const m = /^Bearer +(.+)$/i.exec(String(req.headers.authorization || ''));
  if (!m || !tokenOk(m[1])) {
    adminStatusDenied++;
    if (adminAuthFails.size >= 10000) { // 防无界增长：先清过期窗口，仍超淘汰最旧
      for (const [k, v] of adminAuthFails) if (now - v.windowStart >= ADMIN_AUTH_WINDOW_MS) adminAuthFails.delete(k);
      while (adminAuthFails.size >= 10000) adminAuthFails.delete(adminAuthFails.keys().next().value);
    }
    if (!rec || now - rec.windowStart >= ADMIN_AUTH_WINDOW_MS)
      adminAuthFails.set(ip, { n: 1, windowStart: now }); else rec.n++;
    return json(401, { ok: false, error: 'unauthorized' },
      { 'www-authenticate': 'Bearer realm="luoyang-mp-admin"' });
  }
  adminAuthFails.delete(ip); // 成功清失败计数，正常轮询永不被误锁
  if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET' });
  adminStatusOk++;
  return json(200, adminStatusPayload());
}

const server = http.createServer({ maxHeaderSize: 16384 }, (req, res) => {
  // HTTP 管线慢读者背压（2026-12-30 Muse施工，非Opus）：探针实证单连接
  // 管线 30000 条 GET /healthz 且不读响应时服务器 RSS 68MB→124MB 无界
  // 增长（WS 软/硬上限不覆盖 HTTP 面）。队列不在 writableLength（Node
  // 等 socket 排空才发下一条管线请求，handler 处恒近 0，实测 max=0），
  // 而在解析器已解析待处理的请求对象队列；maxRequestsPerSocket 只停
  // 处理不停解析，内存仍涨（实测 +19MB）。故按连接计数：单连接 HTTP
  // 请求超 1000 条直接 destroy 并计数，解析队列随 socket 丢弃，内存
  // 上界约一个读块的请求对象（实测 handled 停在约 1900、RSS 不再涨）。
  // 正常探活/轮询单连接远低于 1000 条（health 每 5 秒一条也要 83 分钟
  // 才撞限，撞限后客户端重连即可）；WS upgrade 不走此 handler 不受影响。
  // writableLength 超软上限一并 destroy 作纵深（响应异常积压时）。
  req.socket._httpReqs = (req.socket._httpReqs || 0) + 1;
  if (req.socket._httpReqs > 1000 || req.socket.writableLength > OUTBOUND_SOFT) {
    if (!req.socket._httpDropped) { req.socket._httpDropped = true; httpBackpressureDrops++; }
    try { req.socket.destroy(); } catch {}
    return;
  }
  // 本服 HTTP 面只有只读 GET 端点，永不读请求体：带 body 的请求照常回
  // 状态码，但响应后立即断开，不让对方靠大 body 流长期占连接/灌入站
  // （探针实证 POST /healthz 带 100MB Content-Length 时响应后 socket
  // 仍持有）。connection: close 明示不复用此连接。
  if (req.headers['transfer-encoding'] !== undefined ||
      Number(req.headers['content-length'] || 0) > 0) {
    res.setHeader('connection', 'close');
    res.on('finish', () => { try { req.socket.destroy(); } catch {} });
  }
  let pathname = req.url;
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}
  // 路径只认原始逐字形（2026-12-30 Muse施工，非Opus）：探针实证
  // /./health、/x/../health、/%2e/health、绝对形式 http://host/health、
  // /health#frag 经 WHATWG URL 规范化后都映射到 /health，/admin\status
  // 同理映射到 /admin/status——反代（如 Caddy handle /health、/admin*）
  // 若按原始路径匹配就可能漏拦，详细诊断面绕过纵深防御。现要求原始
  // 路径（? 前）与规范化 pathname 逐字相等，变体一律 404，源站行为不
  // 依赖反代的规范化口径；合法 curl/监控/反代都用逐字路径+可选查询串。
  if (String(req.url || '').split('?')[0] !== pathname) {
    res.writeHead(404, { 'content-length': '0', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff' }); return res.end();
  }
  if (pathname === '/admin/status') return handleAdminStatus(req, res);
  // /healthz：给反代/监控的最小健康检查，只报在线/上限/运行时长/版本，
  // 绝不含内测码、管理员令牌、玩家 IP/昵称等任何敏感信息。停机排空中回 503
  // （ok:false,error:shutting_down），让反代/监控把流量摘走而非继续探活成功。
  if (pathname === '/healthz') {
    if (req.method !== 'GET') { res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', allow: 'GET' });
      return res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' })); }
    res.writeHead(shuttingDown ? 503 : 200,
      { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' });
    return res.end(JSON.stringify({ ok: !shuttingDown,
      ...(shuttingDown ? { error: 'shutting_down' } : {}),
      online: players.size, max: MAX_PLAYERS,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000), version: SERVER_VERSION }));
  }
  // /health：本地诊断用（状态字段较多），公网经 Caddy 时应拦截此路径（见 Caddyfile.example）；
  // 远程/脚本轮询请用令牌保护的 /admin/status，不要为 /health 放行反代。
  if (pathname === '/health') {
    if (req.method !== 'GET') { res.writeHead(405, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', allow: 'GET' });
      return res.end(JSON.stringify({ ok: false, error: 'method_not_allowed' })); }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff' });
    return res.end(JSON.stringify({ ok: true, online: players.size, max: MAX_PLAYERS,
      sensitiveWords: SENSITIVE_WORDS.length, sensitiveMode: SENSITIVE_MODE,
      adminEnabled: !!ADMIN_TOKEN, chatLog: !!CHAT_LOG_FILE, reports: reports.length,
      moveRejected, unauth: unauthConns.size, unauthRejected, helloTimeouts, handshakeRejected,
      authFailures, authLocks, authRateRejected, authFailEntries: authFails.size,
      heartbeatPings, heartbeatPongs, heartbeatTimeouts,
      outboundDropped, slowConsumerDrops, chatRateDropped, pmRateDropped,
      inboundRateDrops, joinRateRejected, httpSlowDrops, httpBackpressureDrops,
      adminStatusOk, adminStatusDenied, shutdownRejected, shuttingDown,
      logWritten, logDropped, logWriteErrors, logRotations,
      stateRestoredMutes, stateRestoredReports, stateCorrupt,
      stateExpiredDropped, stateSaves, stateSaveErrors,
      outboundQueued: [...players.values()].reduce((a, p) => a + p.socket.writableLength, 0) })); }
  if (req.headers['sec-websocket-key'] !== undefined ||
      req.headers['sec-websocket-version'] !== undefined) {
    // 带 WS 握手头却没进 upgrade：Upgrade/Connection token 缺失或不对，按畸形握手拒绝
    handshakeRejected++;
    res.writeHead(400, { connection: 'close', 'content-length': '0' }); return res.end();
  }
  res.writeHead(404); res.end();
});
// HTTP 入站有界（2026-12-30 Muse施工，非Opus）：请求头须在
// HTTP_HEADERS_TIMEOUT_MS 内到齐（默认 10 秒，Node 默认 60 秒时探针实证
// 300 条半截请求头可长期持有且不计入未认证上限）；请求头个数上限 100
// （合法浏览器/反代远低于此）；总连接数上限 = 玩家上限 + 未认证总上限
// + 256（健康检查/反代连接余量），超限新连接由 Node 直接拒绝，文件
// 句柄有界。慢速连接填满上限时新玩家会被拒，但半截头 10 秒即回收，
// 且已在线玩家不受影响——有界拒绝优于句柄耗尽全服不可用。
server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
server.requestTimeout = HTTP_HEADERS_TIMEOUT_MS + 5000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.maxConnections = MAX_PLAYERS + MAX_UNAUTH_TOTAL + 256;
// 实测本机 Node 24 的 headersTimeout/requestTimeout 对半截请求头不触发
// （设 1 秒、8 秒后连接仍持有，裸 http.createServer 同样复现），故手动
// 计时：连接建立即武装，首个完整请求头到达（request 事件）或 WS
// upgrade 成功即解除；keep-alive 响应结束后重新武装等下一请求头
// （空闲连接另有 keepAliveTimeout 5 秒先关）。超时直接 destroy 并计数。
server.on('connection', socket => {
  const arm = () => { clearTimeout(socket._hdrTimer);
    const base = socket.bytesRead;
    socket._hdrTimer = setTimeout(() => {
      // 只把「发了半截头」或「连上从未完成请求」计为慢速连接；keep-alive
      // 空闲连接（已服务过请求、武装后无新字节）静默关闭不计数——默认
      // 10 秒头超时大于 5 秒 keepAlive，空闲连接通常先被 keepAlive 关，
      // 这里只兜底配置把头超时设得比 keepAlive 还短的情况。
      if (socket.bytesRead > base || !socket._hdrServed) httpSlowDrops++;
      try { socket.destroy(); } catch {} }, HTTP_HEADERS_TIMEOUT_MS);
    socket._hdrTimer.unref?.(); };
  socket._hdrArm = arm; arm();
  socket.on('close', () => clearTimeout(socket._hdrTimer));
});
server.on('request', (req, res) => { clearTimeout(req.socket._hdrTimer);
  req.socket._hdrServed = true;
  res.on('finish', () => req.socket._hdrArm?.()); });
server.on('upgrade', (req, socket, head) => {
  clearTimeout(socket._hdrTimer); socket._hdrArm = null; // WS 长连接不受请求头计时约束
  if (shuttingDown) { // 停机排空：新升级明确拒绝，不占名额不进 busy 路径
    shutdownRejected++;
    trackDrainWrite(socket);
    try { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\nRetry-After: 5\r\n\r\n');
      socket.end(); } catch {}
    setTimeout(() => socket.destroy(), 1000).unref?.();
    return;
  }
  const hsErr = handshakeError(req); // 先校验：畸形握手不占未认证名额、不进 busy 路径
  if (hsErr) return rejectHandshake(socket, hsErr);
  const ip = clientIp(req);
  // 未认证并发超限（同 IP 或全服）：只拒这一条新连接。code=busy 不在客户端致命名单，
  // 正常玩家会指数退避自动重连；已认证玩家与已占名额者不受影响。
  if ((unauthByIp.get(ip) || 0) >= MAX_UNAUTH_PER_IP || unauthConns.size >= MAX_UNAUTH_TOTAL) {
    unauthRejected++;
    if (wsAccept(req, socket)) {
      wsSend(socket, JSON.stringify({ t: 'error', code: 'busy', text: '连接人数较多，稍后自动重试' }));
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref?.(); // 对方不关也强制回收
    }
    return;
  }
  if (!wsAccept(req, socket)) return;
  const p = { id: nextId++, socket, ip, authed: false, unauthCounted: true, helloTimer: null,
    name: '', me: null, x: 0, y: 0, z: 0, ry: 0, mode: 'walk', veh: 0, color: 0, look: null, lookAt: 0, cell: '', seen: new Set(),
    bucket: [], rate: null, dirty: false, gone: false, closed: false, lastSeen: Date.now(),
    recent: [], lastReport: 0, adminFails: 0, lastMuteNotice: 0,
    moveBudget: 0, tpTokens: 0, moveAt: 0, moveRejectAt: 0, moveCand: null };
  unauthConns.add(p);
  unauthByIp.set(ip, (unauthByIp.get(ip) || 0) + 1);
  let buf = Buffer.alloc(0), frag = [], fragBytes = 0, fragActive = false;
  let dead = false, frameWindowAt = 0, frameCount = 0;
  let inTokens = INBOUND_BURST, inAt = Date.now(); // 入站字节令牌桶（见 config.mjs）
  // cleanup 幂等：close/error/end 多路触发只下线一次（drop gone 守卫 +
  // releaseUnauth 标记守卫），并置终局 closed 拦截其后半开补发帧
  const cleanup = () => { p.closed = true; clearTimeout(p.helloTimer); releaseUnauth(p); drop(p); };
  // 协议错误：回对应 close 码后断开并立即清理（不等对方 FIN），对方不关也强制回收
  const fail = code => {
    if (dead) return; dead = true; buf = Buffer.alloc(0); frag = []; fragBytes = 0; fragActive = false;
    const payload = Buffer.alloc(2); payload.writeUInt16BE(code);
    try { wsFrame(socket, 8, payload); socket.end(); } catch {}
    cleanup();
    setTimeout(() => socket.destroy(), 1000).unref?.();
  };
  // hello 超时：连上后 HELLO_TIMEOUT_MS 内没认证成功就断（发非 hello 消息不续命，
  // 否则发 ping 即可长期占 socket）；认证成功时在 handle 里清掉此计时器。
  p.helloTimer = setTimeout(() => {
    if (p.authed || p.closed) return;
    helloTimeouts++;
    send(p, { t: 'error', code: 'hello_timeout', text: '连接超时，请重试' });
    closeConn(p); // 终局：超时后同连接补发 hello 不再认证（见 closeConn）
  }, HELLO_TIMEOUT_MS);
  p.helloTimer.unref?.();
  const onData = chunk => {
    if (dead || p.closed) return; // 终局连接半开补发字节不进解析/不占入站预算
    // 入站字节预算（2026-12-30 Muse施工，非Opus）：按原始字节（含帧头/掩码）
    // 扣令牌，在拼包/解掩码之前判定，洪水 chunk 不进内存拷贝。单帧 4096B
    // 与 300 帧/秒只限形状不限字节速率（290 帧/秒 × 4096B ≈ 1.1MB/s 实测
    // 不断线）；合法 pos 10Hz 约 700B/s，默认突发 64KiB/回充 16KiB/s 远在
    // 合法量之上。超限回 1008 断该连接（客户端退避重连），不影响他人。
    const nowIn = Date.now();
    inTokens = Math.min(INBOUND_BURST, inTokens + (nowIn - inAt) * INBOUND_REFILL / 1000);
    inAt = nowIn; inTokens -= chunk.length;
    if (inTokens < 0) { inboundRateDrops++; return fail(1008); }
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), rsv = buf[0] & 0x70, op = buf[0] & 0x0f, masked = !!(buf[1] & 0x80);
      const lenCode = buf[1] & 0x7f;
      // 头部即可判定的协议错误不等载荷到齐：RSV（未协商扩展）、未掩码（§5.1 服务器必须断）、
      // 保留 opcode、二进制（应用层只收文本）、碎片化控制帧、控制帧长度码 >125（§5.5）
      if (rsv || !masked || (op >= 3 && op <= 7) || op >= 11) return fail(1002);
      if (op === 2) return fail(1003);
      if (op >= 8 && (!fin || lenCode > 125)) return fail(1002);
      if (op === 1 && fragActive) return fail(1002); // 上一条碎片消息未结束又来新数据帧
      if (op === 0 && !fragActive) return fail(1002); // 无起始帧的续帧
      let len = lenCode, off = 2;
      if (lenCode === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4;
        if (len < 126) return fail(1002); } // 非最小长度编码（§5.2）
      else if (lenCode === 127) { if (buf.length < 10) return;
        if (buf[2] & 0x80) return fail(1002); // 64 位长度最高位必须为 0
        const big = buf.readBigUInt64BE(2); off = 10;
        if (big < 65536n) return fail(1002); // 非最小长度编码
        if (big > BigInt(MAX_PAYLOAD)) return fail(1009);
        len = Number(big); }
      if (len > MAX_PAYLOAD) return fail(1009);
      // 碎片重组总量与单帧同限，且在载荷到齐前按声明长度判定，防分片绕过上限堆内存
      if (op <= 1 && fragBytes + len > MAX_PAYLOAD) return fail(1009);
      if (op <= 1 && frag.length >= MAX_FRAGMENTS) return fail(1009);
      const maskOff = off; off += 4; // 已校验必掩码
      if (buf.length < off + len) return; // 半帧：等后续 TCP 分片（未认证受 hello 超时、已认证受心跳约束）
      const mask = buf.subarray(maskOff, maskOff + 4);
      const payload = Buffer.from(buf.subarray(off, off + len).map((b, i) => b ^ mask[i & 3]));
      buf = buf.subarray(off + len);
      // 帧速率上限（含 ping/空碎片洪泛）：合法 pos 10Hz 远低于此，超限只断该连接
      const nowMs = Date.now();
      if (nowMs - frameWindowAt >= 1000) { frameWindowAt = nowMs; frameCount = 0; }
      if (++frameCount > MAX_FRAMES_PER_SEC) return fail(1008);
      if (op === 8) { // close：载荷 0 或 >=2 字节，1 字节非法；码与理由须合法（§5.5.1/§7.4）
        if (len === 1) return fail(1002);
        if (len >= 2 && !validCloseCode(payload.readUInt16BE(0))) return fail(1002);
        if (len > 2) { try { utf8Strict.decode(payload.subarray(2)); } catch { return fail(1007); } }
        dead = true; buf = Buffer.alloc(0);
        try { wsFrame(socket, 8, payload); socket.end(); } catch {} // 回显同码/理由
        cleanup();
        setTimeout(() => socket.destroy(), 1000).unref?.();
        return;
      }
      // 帧层 ping/pong 同样证明对端协议栈存活，刷新存活时间（2026-12-30 Muse施工）：
      // 原实现只认应用层文本，只发帧 ping 的活连接会被误杀；服务器探活 ping 的
      // 自动 pong（浏览器协议栈代回，页面 JS 不可见）也靠这里保活切后台的空闲玩家。
      // 未认证连接刷新无用：hello 超时计时器独立，不因帧 ping 续命。
      // 帧 pong 属可丢弃：队列超软上限跳过（防不读数据的客户端以 300 帧/秒 ping 洪泛堆队列）
      if (op === 9) { p.lastSeen = nowMs;
        if (socket.writableLength <= OUTBOUND_SOFT) wsFrame(socket, 10, payload); continue; } // ping（含碎片消息中途插入，合法）
      if (op === 10) { p.lastSeen = nowMs; if (p.authed) heartbeatPongs++; continue; }
      // op 1/0 文本碎片重组
      frag.push(payload); fragBytes += len; fragActive = true;
      if (fin) {
        const whole = Buffer.concat(frag); frag = []; fragBytes = 0; fragActive = false;
        let text; try { text = utf8Strict.decode(whole); } catch { return fail(1007); }
        try { handle(p, text); } catch { /* 单连接错误不拖垮全服 */ }
      }
    }
  };
  socket.on('data', onData);
  if (head && head.length) onData(head); // 与握手同包到达的首帧字节（Node 放在 head 里，原被丢弃）
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  // 客户端直接断 TCP（不发 WS close 帧）时升级 socket 只发 'end' 不发 'close'，
  // 不处理则未认证名额要等 hello 超时、已认证玩家要等心跳清理才释放。
  socket.on('end', () => { cleanup(); try { socket.end(); } catch {} });
});
// 已认证连接心跳（2026-12-30 Muse施工，非Opus）：
// 存活口径 = 任一入站帧刷新 lastSeen（完整文本消息经 handle、帧 ping/pong 在
// 帧解析处；碎片帧不单独刷新，防慢滴碎片续命，完整消息到齐才算）。
// 服务器周期探活：给已认证玩家发帧层 ping，浏览器协议栈自动回 pong——
// 空闲玩家（站着看风景/聊天不发 pos）前台靠客户端 10 秒应用 ping、切后台
// 应用定时器被节流时靠自动 pong，都不误杀。不回 pong 的客户端只要还发
// 应用消息同样存活，探活不作强制要求（协议兼容）。完全无入站帧（半开/
// 僵尸：断网未发 FIN、NAT 映射过期、进程假死）超时后 destroy+drop，
// 释放玩家名额并通知附近玩家。背压严重的 socket 跳过本轮探活（不堆队列），
// 它若同时无入站仍会被超时回收。
const pingTimer = HEARTBEAT_PING_MS > 0 ? setInterval(() => {
  const payload = Buffer.from(String(Date.now()));
  for (const p of players.values()) {
    if (p.closed || p.socket.destroyed || p.slowDropped || p.socket.writableLength > OUTBOUND_SOFT) continue;
    try { wsFrame(p.socket, 9, payload); heartbeatPings++; } catch {}
  }
}, HEARTBEAT_PING_MS) : null;
pingTimer?.unref?.();
const sweep = setInterval(() => {
  const now = Date.now();
  for (const p of [...players.values()]) {
    // 队列已超硬上限主动回收（2026-12-30 Muse施工，非Opus）：旧口径只在
    // 下一条必须送达消息 send() 时才断，探针实证队列顶过硬上限后只要不再
    // 来必须送达消息（只发 pos 保活），慢消费者可长期占名额+持超限队列，
    // 与「超硬上限断开」口径不符。现 sweep 周期复查：超限即 evictSlow；
    // 队列在 sweep 间隔内排空回落到硬上限以下者不误断（短暂卡顿恢复）。
    if (!p.closed && p.socket.writableLength > OUTBOUND_HARD) { evictSlow(p); continue; }
    if (p.xfer && !p.xfer.saving && p.xfer.stale(now, cloud.limits)) { const id = p.xfer.id; p.xfer = null; cloudAck(p, id, { ok: false, code: 'cloud_bad' }); } // 存档传到一半没动静：放掉攥着的内存
    if (now - p.lastSeen > HEARTBEAT_TIMEOUT_MS) {
      heartbeatTimeouts++; p.closed = true;
      try { p.socket.destroy(); } catch {} drop(p);
    }
  }
}, HEARTBEAT_SWEEP_MS);
sweep.unref?.();
// 优雅关闭：通知全服、关连接、停监听后退出（SIGTERM/SIGINT）。排空口径：
// 置 shuttingDown 后 healthz 转 503、新 WS 升级 503、在途消息不再处理；
// 存量玩家收维护通知+close 帧，未认证连接直接销毁。监听先保留
// SHUTDOWN_DRAIN_MS 宽限再关：信号到达时已在 backlog/半截头里的在途连接
// 与反代探活须拿到明确 503，若立即 server.close()，尚未被 accept 的连接
// 会被静默丢弃（客户端只见空响应，实测复现）。宽限内 shuttingDown 已置位，
// 不新认证、不占名额（在途消息不再处理，故日志队列只减不增）。宽限后关
// 监听+回收空闲 HTTP 连接（不等 keep-alive 超时）；退出须等 socket 写出
// 与日志队列都排空（maybeExit），其后 1.5 秒兜底强退（日志写挂死时至多
// 丢在途批，不无限拖停机）；排空期间再来一次信号视为运维要求立即停，
// 退出码 1（区别于正常优雅退出 0），此时在途日志可能丢失。
const SHUTDOWN_DRAIN_MS = 1000;
function shutdown(sig) {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  flushLogs().then(() => { logsFlushed = true; maybeExit(); });
  try { broadcastChat({ t: 'sys', text: '服务器维护中，联机即将断开' }); } catch {}
  for (const p of players.values()) { trackDrainWrite(p.socket);
    try { wsFrame(p.socket, 8); p.socket.end(); } catch {} }
  for (const p of unauthConns) { clearTimeout(p.helloTimer); try { p.socket.destroy(); } catch {} }
  clearInterval(sweep); if (pingTimer) clearInterval(pingTimer);
  setTimeout(() => {
    server.close(() => { serverClosed = true; maybeExit(); });
    server.closeIdleConnections?.();
  }, SHUTDOWN_DRAIN_MS).unref?.();
  setTimeout(() => process.exit(0), SHUTDOWN_DRAIN_MS + 1500).unref?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
// 监听失败清晰退出（2026-12-30 Muse施工）：探针实证端口冲突/地址不可用/
// 主机名解析失败此前是未处理 'error' 事件的 Node 堆栈，运维看不出是配置
// 问题还是程序 bug。现只报错误码与监听地址（不含内测码/令牌），退出码 1，
// 不半启动（失败即整进程退出，systemd Restart=on-failure 会重试并留日志）。
let listening = false;
server.on('error', e => {
  const code = e && e.code || 'unknown';
  if (!listening) {
    const hint = code === 'EADDRINUSE' ? '端口已被占用（已有实例在跑或端口被其他服务占），换 PORT 或先停旧实例'
      : code === 'EACCES' ? '无权限绑定该地址/端口（小于 1024 的端口不应以 root 跑，请用 Caddy 反代到高端口）'
      : code === 'EADDRNOTAVAIL' || code === 'ENOTFOUND' ? 'HOST 地址在本机不存在或解析失败，检查 HOST 是否写对（公网部署应为 127.0.0.1）'
      : '检查 HOST/PORT 配置与系统日志';
    console.error(`[startup] 监听失败 code=${code} 地址=${HOST}:${PORT}：${hint}，进程退出（未对外提供服务）`);
  } else if (!shuttingDown) {
    console.error(`[server] 运行期服务器错误 code=${code}，进程退出等待重启（不含玩家/秘密信息）`);
  } else return;
  process.exit(1);
});
server.listen(PORT, HOST, () => { listening = true; console.log(`luoyang-mp v${SERVER_VERSION} listening ${HOST}:${PORT} mode=${CFG.deployMode} max=${MAX_PLAYERS} ` +
  `codes=${OPEN_ACCESS ? 'open' : BETA_CODES.length} sensitive=${SENSITIVE_WORDS.length}(${SENSITIVE_MODE}) ` +
  `admin=${ADMIN_TOKEN ? 'on' : 'off'} chatLog=${CHAT_LOG_FILE ? 'on' : 'off'} reportLog=${REPORT_LOG_FILE ? 'on' : 'off'} state=${STATE_FILE ? 'on' : 'off'} ` +
  `logRotate=${LOG_MAX_BYTES ? LOG_MAX_BYTES + 'Bx' + LOG_MAX_FILES : 'off'} ` +
  `helloTimeout=${HELLO_TIMEOUT_MS}ms unauthPerIp=${MAX_UNAUTH_PER_IP} unauthTotal=${MAX_UNAUTH_TOTAL} trustProxy=${TRUST_PROXY ? 'on' : 'off'} ` +
  `authFail=${AUTH_FAIL_MAX}/${AUTH_FAIL_WINDOW_MS}ms lock=${AUTH_LOCK_MS}..${AUTH_LOCK_MAX_MS}ms ` +
  `heartbeatTimeout=${HEARTBEAT_TIMEOUT_MS}ms heartbeatPing=${HEARTBEAT_PING_MS ? HEARTBEAT_PING_MS + 'ms' : 'off'} ` +
  `outboundSoft=${OUTBOUND_SOFT} outboundHard=${OUTBOUND_HARD} ` +
  `chatRate=${CHAT_BURST}/${CHAT_REFILL_MS}ms pmRate=${PM_BURST}/${PM_REFILL_MS}ms ` +
  `inbound=${INBOUND_BURST}B+${INBOUND_REFILL}B/s joinRate=${JOIN_BURST}/${JOIN_REFILL_MS}ms ` +
  `httpHeadersTimeout=${HTTP_HEADERS_TIMEOUT_MS}ms maxConn=${MAX_PLAYERS + MAX_UNAUTH_TOTAL + 256} ` +
  `origins=${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.length : 'any'}`); });
