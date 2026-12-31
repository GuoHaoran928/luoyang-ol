// 网上洛阳联机服务器启动配置校验（零依赖，Node >= 18）
// 施工：Muse（2026-12-29 非美术活临时放宽，非 Opus 成果）。
// 原则：本地默认可跑（只警告）；DEPLOY_MODE=public 时弱配置直接拒绝启动（fail closed）。
// 警告/错误信息绝不包含内测码、管理员令牌等秘密值本身。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const SERVER_VERSION = '0.2.0';
export const DEFAULT_BETA_CODE = 'luoyang-beta'; // 仅本地原型默认值，公网模式禁用

const PLACEHOLDER_RE = /replace|change[_-]?me|example|placeholder|your[_-]/i;

// ---- 未知 env 拼写检测（2026-12-30 Muse施工，非Opus）----
// 探针实证：DEPLOY_MOD=public / deploy_mode=public / BETA_CODE=... 这类
// 变量名拼错此前被静默忽略，服务器以 local 默认内测码正常监听，运维却
// 以为已进公网硬化。现分两级（只报变量名、绝不报值，拼错的 ADMIN_TOKNE
// 值仍是秘密）：与已知名仅大小写不同、尾部差 1-2 字符、或长名差一个
// 编辑操作（增/删/改/相邻换位）=> 拒绝启动并提示正确拼写；仅同族前缀
// （如 CHAT_LOG_FILE_OLD）=> 警告。无关环境变量（PATH/HOME/代理变量等）
// 不触发：HOME 与 HOST 差两个编辑操作且短名不查编辑距离，HTTP_PROXY
// 等代理变量显式豁免同族警告。
const KNOWN_ENV = ['DEPLOY_MODE', 'HOST', 'PORT', 'MAX_PLAYERS', 'BETA_CODES',
  'ALLOW_NO_BETA_CODE', 'ADMIN_TOKEN', 'SENSITIVE_MODE', 'SENSITIVE_WORDS',
  'SENSITIVE_WORDS_FILE', 'ALLOW_PLACEHOLDER_SENSITIVE_WORDS', 'CHAT_LOG_FILE',
  'REPORT_LOG_FILE', 'LOG_MAX_BYTES', 'LOG_MAX_FILES', 'ALLOW_NO_REPORT_LOG',
  'STATE_FILE', 'STATE_RETENTION_DAYS', 'LEADERBOARD_FILE', 'HEARTBEAT_TIMEOUT_MS',
  'HEARTBEAT_SWEEP_MS', 'HEARTBEAT_PING_MS', 'REPORT_GAP_MS', 'HELLO_TIMEOUT_MS',
  'MAX_UNAUTH_PER_IP', 'MAX_UNAUTH_TOTAL', 'TRUST_PROXY', 'AUTH_FAIL_MAX',
  'AUTH_FAIL_WINDOW_MS', 'AUTH_LOCK_MS', 'AUTH_LOCK_MAX_MS', 'AUTH_FAIL_MEMORY_MS',
  'ALLOWED_ORIGINS', 'OUTBOUND_SOFT_BYTES', 'OUTBOUND_HARD_BYTES', 'CHAT_BURST',
  'CHAT_REFILL_MS', 'PM_BURST', 'PM_REFILL_MS', 'INBOUND_BURST_BYTES',
  'INBOUND_REFILL_BYTES_PER_SEC', 'JOIN_RATE_BURST', 'JOIN_RATE_REFILL_MS',
  'HTTP_HEADERS_TIMEOUT_MS'];
const KNOWN_ENV_SET = new Set(KNOWN_ENV);
const ENV_FAMILY_EXEMPT = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'NO_PROXY', 'FTP_PROXY']);
function editDistance1(a, b) { // 增/删/改/相邻换位恰好一次
  if (a === b) return false;
  if (a.length === b.length) {
    const diff = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    return diff.length === 1 ||
      (diff.length === 2 && diff[1] === diff[0] + 1 &&
        a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]);
  }
  if (Math.abs(a.length - b.length) !== 1) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0, skipped = false;
  for (let j = 0; j < long.length; j++) {
    if (short[i] === long[j]) i++;
    else if (!skipped) skipped = true;
    else return false;
  }
  return true;
}
function checkUnknownEnv(env, errors, warnings) {
  const families = new Set(KNOWN_ENV.map(n => n.split('_')[0]));
  for (const key of Object.keys(env)) {
    if (KNOWN_ENV_SET.has(key)) continue;
    const upper = key.toUpperCase();
    const near = KNOWN_ENV.find(n => upper === n ||
      (Math.min(upper.length, n.length) >= 4 &&
        Math.abs(upper.length - n.length) <= 2 &&
        (upper.startsWith(n) || n.startsWith(upper))) ||
      (n.length >= 8 && upper.length >= 7 && editDistance1(upper, n)));
    if (near) {
      errors.push(`环境变量 ${key} 不是已知配置名，疑似 ${near} 拼写错误，已拒绝启动（拼错会被静默忽略、配置不生效；改对拼写或删掉该变量）`);
    } else if (key.includes('_') && families.has(upper.split('_')[0]) &&
        !ENV_FAMILY_EXEMPT.has(upper)) {
      warnings.push(`环境变量 ${key} 不是已知配置名，将被忽略（若是联机配置拼写错误请改对，正确名见 .env.example）`);
    }
  }
}

function parseBool(env, name, warnings) {
  const raw = env[name];
  if (raw === undefined) return false;
  const v = String(raw).trim().toLowerCase(); // 首尾空白（如 CRLF 残留）不算写错
  if (v === '') return false;
  if (['1', 'true', 'yes'].includes(v)) return true;
  if (['0', 'false', 'no'].includes(v)) return false;
  warnings.push(`${name} 的值无法识别，按未开启处理（只接受 1/true/yes 开启，0/false/no 关闭）`);
  return false; // 无法识别一律不开启，防误开危险开关
}

function parseIntEnv(env, name, fallback, errors) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const v = String(raw).trim();
  if (!/^-?\d+$/.test(v)) { // NaN/浮点/科学计数/十六进制/带 + 号一律拒绝，不静默截断
    errors.push(`${name} 必须是整数，当前值无法解析`);
    return fallback;
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n)) { // 超大数字串此前解析成 Infinity/丢精度进配置
    errors.push(`${name} 超出安全整数范围，拒绝启动`);
    return fallback;
  }
  return n;
}

// 解析软链链到真实落盘路径（含悬空软链）；软链成环返回 null。
// 探针实证旧同文件检查只比 path.resolve 字面路径：STATE_FILE 软链指向
// 举报日志、硬链同 inode、悬空软链指向不存在目录、软链成环全部放行，
// 状态快照保存时会覆盖日志或静默写失败。
function canonicalPath(file) {
  let cur = path.resolve(file);
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    let st; try { st = fs.lstatSync(cur); } catch { break; }
    if (!st.isSymbolicLink()) break;
    try { cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur)); }
    catch { break; }
  }
  try { return fs.realpathSync(cur); } catch {
    try { return path.join(fs.realpathSync(path.dirname(cur)), path.basename(cur)); }
    catch { return cur; }
  }
}
function sameFile(a, b) { // 同一真实路径（软链/相对路径）或同一 inode（硬链）
  if (!a || !b) return false;
  const ca = canonicalPath(a), cb = canonicalPath(b);
  if (ca && cb && ca === cb) return true;
  try {
    const sa = fs.statSync(a), sb = fs.statSync(b);
    return sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch { return false; }
}

function checkLogPath(name, file, errors, warnings, what = '日志') {
  if (!file) return;
  const target = canonicalPath(file); // 软链须查真实目标的目录/文件，不是链接所在目录
  if (!target) { errors.push(`${name} 是成环的软链，无法落盘，拒绝启动`); return; }
  const dir = path.dirname(target);
  try { fs.accessSync(dir, fs.constants.W_OK); }
  catch { errors.push(`${name} 指向的目录不存在或不可写，${what}会静默丢失，拒绝启动（先建目录并给运行用户写权限）`); return; }
  // 轮换要 rename 旧文件，目录不可写时轮换会失败；上面已查目录可写。
  let st = null;
  try { st = fs.statSync(target); } catch {} // 不存在（含悬空软链）：首次落盘时以 0600 新建
  if (st) {
    // 目录/FIFO/设备（如 /dev/full）不是日志文件：追加会逐条失败刷屏或阻塞
    // 写队列，拒绝启动而不是等上线后静默丢日志。要丢弃日志就别设该变量。
    if (!st.isFile()) { errors.push(`${name} 指向的不是普通文件（目录/FIFO/设备），拒绝启动`); return; }
    try { fs.accessSync(target, fs.constants.W_OK); }
    catch { errors.push(`${name} 指向的文件存在但不可写，拒绝启动`); return; }
    // 新建文件由服务器以 0600 创建（不依赖 umask/systemd UMask）；存量文件
    // 权限不擅自改（可能有日志采集的组读需求），但组/其他可读必须警告：
    // 聊天/私聊/举报内容不应被同机其他用户读走。状态文件例外：每次保存
    // 原子替换后恒为 0600，存量宽松权限在首次保存时即收紧（见 server.mjs）。
    if (st.mode & 0o077)
      warnings.push(what === '状态'
        ? `${name} 已存在且组/其他用户可访问：含禁言名单与处置记录，建议 chmod 600（服务器首次保存时原子替换为 600）`
        : `${name} 已存在且组/其他用户可访问：日志含聊天/举报内容，建议 chmod 600 后再启动（新建与轮换后的文件服务器自动以 600 创建）`);
  }
}

// env: 环境变量对象；opts.sensitiveWordCount: 已加载敏感词数量（服务器传入，单测可模拟）
// 返回 { config, warnings, errors }；errors 非空时调用方必须拒绝启动。
export function parseConfig(env = process.env, opts = {}) {
  const warnings = [], errors = [];
  checkUnknownEnv(env, errors, warnings);

  const deployMode = String(env.DEPLOY_MODE || 'local').trim().toLowerCase() || 'local';
  if (!['local', 'public'].includes(deployMode))
    errors.push('DEPLOY_MODE 只接受 local 或 public，拼写错误时拒绝启动（防误以为已进公网硬化模式）');
  const publicMode = deployMode === 'public';

  const port = parseIntEnv(env, 'PORT', 8787, errors);
  if (port < 1 || port > 65535) errors.push('PORT 必须在 1-65535 之间');
  if (publicMode && port < 1024)
    warnings.push('公网模式 PORT 小于 1024：Node 进程不应以 root 跑，请用 Caddy 反代 443 到本机高端口');

  // 默认只绑回环：公网经 Caddy 反代，8787 不直接暴露；局域网联调需显式 HOST=0.0.0.0
  const host = String(env.HOST || '127.0.0.1').trim() || '127.0.0.1';
  // HOST 形态校验（探针实证）：999.999.999.999 此前被当主机名经 DNS 搜索域
  // 解析到意外地址、[::1]/localhost:8787/!!! 要等 listen 抛未处理异常堆栈。
  // 现只接受 IP 字面量（IPv6 不带方括号、可带 %网卡名）或合法主机名，
  // 全数字点分但不是合法 IPv4 的直接拒绝，不交给 DNS 猜。
  const hostBare = host.split('%')[0];
  const hostOk = net.isIP(hostBare) !== 0 ||
    (/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.?$/.test(host) && host.length <= 253 &&
      !/^[\d.]+$/.test(host) &&
      host.split('.').every(l => !l.startsWith('-') && !l.endsWith('-')));
  if (!hostOk)
    errors.push('HOST 必须是 IP 地址（如 127.0.0.1、::1 不带方括号）或合法主机名，不能带端口/方括号/空格');
  if (['0.0.0.0', '::'].includes(host))
    warnings.push(publicMode
      ? 'HOST 绑定全部网卡：联机端口可绕过 Caddy 直接访问，确认防火墙已封该端口，或改回 127.0.0.1'
      : 'HOST 绑定全部网卡：局域网内可访问本机联机端口，联调完记得改回默认');

  const maxPlayers = parseIntEnv(env, 'MAX_PLAYERS', 500, errors);
  if (maxPlayers < 1 || maxPlayers > 5000) errors.push('MAX_PLAYERS 必须在 1-5000 之间');
  else if (maxPlayers > 500) warnings.push('MAX_PLAYERS 超过 500：当前只压测过 500 人上限，调高未经验证');

  // ---- 内测码 / 开放进入 ----
  const allowNoBetaCode = parseBool(env, 'ALLOW_NO_BETA_CODE', warnings);
  const betaExplicit = env.BETA_CODES !== undefined;
  let betaCodes = betaExplicit
    ? env.BETA_CODES.split(',').map(s => s.trim()).filter(Boolean)
    : [DEFAULT_BETA_CODE];
  betaCodes = [...new Set(betaCodes)];
  let openAccess = false;
  if (allowNoBetaCode && betaCodes.length && betaExplicit) {
    warnings.push('ALLOW_NO_BETA_CODE 已开启但 BETA_CODES 也已设置：按内测码模式运行，开放开关被忽略');
  } else if (allowNoBetaCode && (!betaExplicit || !betaCodes.length)) {
    openAccess = true; betaCodes = [];
    warnings.push('⚠️ 开放进入模式（ALLOW_NO_BETA_CODE=1）：任何人无需内测码即可加入，确认这是有意为之');
  }
  if (!openAccess) {
    if (!betaCodes.length)
      errors.push('BETA_CODES 为空且未开启 ALLOW_NO_BETA_CODE：无人能加入。设置内测码，或显式开启开放进入');
    if (betaCodes.includes(DEFAULT_BETA_CODE)) {
      if (publicMode) errors.push('公网模式禁止使用默认内测码（代码里公开的默认值等于没设码），请在环境变量里换成长随机码');
      else warnings.push('正在使用默认内测码（仅限本地原型），对外前必须换掉');
    }
    const weak = betaCodes.filter(c => c.length < 12);
    if (weak.length) {
      if (publicMode) errors.push('公网模式内测码至少 12 位（建议 16 位以上随机串），当前有过短的码');
      else if (weak.some(c => c.length < 8)) warnings.push('内测码过短（不足 8 位），仅适合本地测试');
    }
    if (betaCodes.some(c => PLACEHOLDER_RE.test(c))) {
      if (publicMode) errors.push('BETA_CODES 里还有占位符样式的值（.env.example 没改完），拒绝启动');
      else warnings.push('BETA_CODES 里有占位符样式的值，确认不是把示例原样抄了进来');
    }
  }

  if (betaCodes.some(c => /[\u0000-\u001f\u007f]/.test(c)))
    errors.push('BETA_CODES 含控制字符（多为复制时带入换行/制表），拒绝启动（不含具体值）');

  // ---- 管理员令牌 ----
  const adminToken = String(env.ADMIN_TOKEN || '').trim(); // 首尾空白多为复制/CRLF 残留
  if (/[\u0000-\u001f\u007f]/.test(adminToken))
    errors.push('ADMIN_TOKEN 含控制字符（多为复制时带入换行/制表），拒绝启动（不含具体值）');
  // 探针实证：管理员令牌与任一内测码相同此前公网强配置也放行——每个拿到
  // 内测码的玩家等于拿到管理员令牌（禁言/踢人/查举报全开）。
  if (adminToken && betaCodes.includes(adminToken))
    errors.push('ADMIN_TOKEN 不能与任何内测码相同（内测码发给玩家，等于把管理员令牌发给玩家），请换独立随机串');
  if (!adminToken) {
    if (publicMode) errors.push('公网模式必须设置 ADMIN_TOKEN（无令牌则禁言/踢人/查举报全部禁用，无法处置违规玩家）');
    else warnings.push('未设置 ADMIN_TOKEN：管理功能（禁言/踢人/查举报）整体禁用');
  } else if (adminToken.length < 16 || PLACEHOLDER_RE.test(adminToken)) {
    if (publicMode) errors.push('公网模式 ADMIN_TOKEN 至少 16 位随机串且不能是占位符');
    else warnings.push('ADMIN_TOKEN 过短或像占位符，仅适合本地测试');
  }

  // ---- 敏感词 ----
  const sensitiveModeRaw = String(env.SENSITIVE_MODE || 'mask').trim().toLowerCase() || 'mask';
  if (!['mask', 'reject'].includes(sensitiveModeRaw))
    errors.push('SENSITIVE_MODE 只接受 mask（打码）或 reject（整条拒绝）');
  const sensitiveMode = sensitiveModeRaw === 'reject' ? 'reject' : 'mask';
  const sensitiveWordsFile = String(env.SENSITIVE_WORDS_FILE || '').trim();
  // 探针实证：词表文件指向目录时 access(R_OK) 对目录也成功，本地模式以
  // 0 条词表照常监听（无过滤）；指向 FIFO 时服务器 readFileSync 永久阻塞、
  // 进程半启动不监听也不退出。现要求普通文件且 ≤16MiB（防超大文件拖垮
  // 启动内存）；SENSITIVE_WORDS 环境变量优先时文件根本不读，不再因未用
  // 的坏文件拒绝启动，只警告它被忽略（与 server.mjs 加载优先级对账）。
  if (sensitiveWordsFile && env.SENSITIVE_WORDS) {
    warnings.push('SENSITIVE_WORDS 已设置，SENSITIVE_WORDS_FILE 被忽略（环境变量优先），确认这是有意为之');
  } else if (sensitiveWordsFile) {
    let st = null;
    try { st = fs.statSync(sensitiveWordsFile); } catch {}
    if (!st) errors.push('SENSITIVE_WORDS_FILE 指向的文件不存在或不可读，拒绝启动（防无过滤裸奔）');
    else if (!st.isFile())
      errors.push('SENSITIVE_WORDS_FILE 指向的不是普通文件（目录/FIFO/设备），拒绝启动');
    else if (st.size > 16 * 1024 * 1024)
      errors.push('SENSITIVE_WORDS_FILE 超过 16MiB 上限，拒绝启动（确认不是指错了文件）');
    else {
      try { fs.accessSync(sensitiveWordsFile, fs.constants.R_OK); }
      catch { errors.push('SENSITIVE_WORDS_FILE 指向的文件不存在或不可读，拒绝启动（防无过滤裸奔）'); }
    }
  }
  if (publicMode && env.SENSITIVE_WORDS)
    warnings.push('敏感词经 SENSITIVE_WORDS 环境变量注入：词表会出现在进程环境里，建议改用 SENSITIVE_WORDS_FILE 文件');
  const wordCount = opts.sensitiveWordCount;
  if (typeof wordCount === 'number' && wordCount <= 1) {
    const allowPlaceholder = parseBool(env, 'ALLOW_PLACEHOLDER_SENSITIVE_WORDS', warnings);
    if (publicMode && !allowPlaceholder)
      errors.push('公网模式敏感词表仍是占位表（≤1 条）：换上真实合规词表，或显式 ALLOW_PLACEHOLDER_SENSITIVE_WORDS=1 承担风险');
    else warnings.push('敏感词表是占位表（≤1 条），正式上线前必须换真实合规词表');
  }

  // ---- 日志开关 / 轮换（2026-12-30 Muse施工，非Opus）----
  // 此前日志无上限增长、无轮换：500 人聊天+私聊理论约 750 条/秒落盘，
  // 磁盘与私聊/举报留存都无界。现按大小轮换（file -> file.1 -> ... ->
  // file.N，更旧删除），单文件默认 10MiB、保留 3 份备份，两类日志各自
  // 有界（默认合计上界约 2×10MiB×4=80MiB）。LOG_MAX_BYTES=0 显式关闭
  // 轮换（无界，须自备 logrotate/清理）；LOG_MAX_FILES=0 只留当前文件、
  // 轮换即删旧。留存时长仍是运营/合规决定：按预计日增量调这两个值，
  // 轮换只保证磁盘与留存有界，不承诺保留满多少天。
  const chatLogFile = String(env.CHAT_LOG_FILE || '').trim(); // 纯空白=未设置，不建名为空格的文件
  const reportLogFile = String(env.REPORT_LOG_FILE || '').trim();
  checkLogPath('CHAT_LOG_FILE', chatLogFile, errors, warnings);
  checkLogPath('REPORT_LOG_FILE', reportLogFile, errors, warnings);
  const logMaxBytes = parseIntEnv(env, 'LOG_MAX_BYTES', 10485760, errors);
  const logMaxFiles = parseIntEnv(env, 'LOG_MAX_FILES', 3, errors);
  if (logMaxBytes !== 0 && (logMaxBytes < 1024 || logMaxBytes > 1073741824))
    errors.push('LOG_MAX_BYTES 必须为 0（关闭轮换）或 1024-1073741824 之间');
  if (logMaxFiles < 0 || logMaxFiles > 20)
    errors.push('LOG_MAX_FILES 必须在 0-20 之间（轮换保留的备份份数）');
  if ((chatLogFile || reportLogFile) && logMaxBytes === 0)
    warnings.push('⚠️ LOG_MAX_BYTES=0：日志轮换关闭，文件无上限增长，须自备 logrotate 或定期清理并定留存周期');
  else if ((chatLogFile || reportLogFile) && logMaxBytes > 0 && logMaxBytes < 65536)
    warnings.push('LOG_MAX_BYTES 小于 64KiB：日志会频繁轮换、旧记录很快被删，确认这是测试配置');
  if (chatLogFile)
    warnings.push('聊天日志已开启（含私聊、只存打码后文本）：须告知玩家、限制文件权限、定留存与定期删除周期');
  if (!reportLogFile) {
    const allowNoReportLog = parseBool(env, 'ALLOW_NO_REPORT_LOG', warnings);
    if (publicMode && !allowNoReportLog)
      errors.push('公网模式必须设置 REPORT_LOG_FILE（举报只存内存的话重启即丢），或显式 ALLOW_NO_REPORT_LOG=1');
    else if (publicMode) warnings.push('⚠️ 举报不落盘（ALLOW_NO_REPORT_LOG=1）：重启后举报队列清空');
  }

  // ---- 管理状态持久化（2026-12-30 Muse施工，非Opus）----
  // 此前禁言注册表与踢人记录纯内存：禁言最长 7 天，服务器重启（部署/崩溃/
  // 机器重启）即全部失效，被禁言者重连即可发言；举报虽可落 REPORT_LOG_FILE，
  // 但重启后不回读，admin 查举报为空队列。现分工沿用既有落盘口径：
  //   举报：仍只存 REPORT_LOG_FILE 一份（不另抄一份敏感上下文），启动时回读
  //     当前文件+轮换备份的尾部恢复内存队列（见 server.mjs）。
  //   禁言/处置记录：可选 STATE_FILE 快照（默认关，不设不写任何文件；
  //     每次 mute/unmute/kick 后原子写 0600，启动恢复未过期禁言与处置记录）。
  // 公网未设 STATE_FILE 只大声警告不拒绝启动（可选口径，部署示例已带路径）；
  // 设了但目录不可写/指向非普通文件/与日志同文件则拒绝启动，防静默失效或
  // 状态快照覆盖日志。STATE_RETENTION_DAYS 只管内存队列与处置记录的恢复
  // 窗口（默认 30 天），不删日志文件本身——日志留存仍是运营口径待主人定。
  const stateFile = String(env.STATE_FILE || '').trim();
  checkLogPath('STATE_FILE', stateFile, errors, warnings, '状态');
  const stateRetentionDays = parseIntEnv(env, 'STATE_RETENTION_DAYS', 30, errors);
  if (stateRetentionDays < 1 || stateRetentionDays > 365)
    errors.push('STATE_RETENTION_DAYS 必须在 1-365 之间（举报队列/处置记录的恢复窗口天数）');
  if (!stateFile && publicMode)
    warnings.push('⚠️ 公网模式未设置 STATE_FILE：禁言与踢人记录只存内存，服务器重启后禁言全部失效、处置无记录（举报靠 REPORT_LOG_FILE 回读恢复）');
  if (stateFile && !adminToken)
    warnings.push('已设置 STATE_FILE 但未设置 ADMIN_TOKEN：管理功能禁用，状态文件只会恢复既有禁言、无新处置可记录');

  // ---- 排行榜持久化（2026-12-30 Muse施工，非Opus）----
  // 可选 LEADERBOARD_FILE JSON 快照（默认关=纯内存，重启清榜）；与日志/状态
  // 文件同路径会互相覆盖，拒绝启动。选型说明见 LEADERBOARD.md（文件 vs SQLite）。
  const leaderboardFile = String(env.LEADERBOARD_FILE || '').trim();
  checkLogPath('LEADERBOARD_FILE', leaderboardFile, errors, warnings, '排行榜');
  // 同文件/轮换备份冲突统一核查（探针实证旧字面路径比对漏软链/硬链，
  // 且 STATE_FILE 指向词表文件、LEADERBOARD_FILE 指向日志轮换备份 .1
  // 都会在保存/轮换时互相覆盖）：聊天与举报同文件只警告（共用写队列
  // 混写 JSONL，靠 kind 区分）；其余任意两文件同真实文件一律拒绝；
  // 任一文件落在日志轮换备份名（真实路径.1-.N）上也拒绝。
  const fileEntries = [['CHAT_LOG_FILE', chatLogFile], ['REPORT_LOG_FILE', reportLogFile],
    ['STATE_FILE', stateFile], ['LEADERBOARD_FILE', leaderboardFile],
    ['SENSITIVE_WORDS_FILE', sensitiveWordsFile]].filter(([, f]) => f);
  for (let i = 0; i < fileEntries.length; i++)
    for (let j = i + 1; j < fileEntries.length; j++) {
      const [na, fa] = fileEntries[i], [nb, fb] = fileEntries[j];
      if (!sameFile(fa, fb)) continue;
      if (na === 'CHAT_LOG_FILE' && nb === 'REPORT_LOG_FILE')
        warnings.push('CHAT_LOG_FILE 与 REPORT_LOG_FILE 指向同一文件：聊天/私聊与举报将混写同一 JSONL（靠 kind 字段区分），确认这是有意为之');
      else
        errors.push(`${na} 不能与 ${nb} 指向同一文件（含软链/硬链指向同一真实文件，保存/轮换会互相覆盖），拒绝启动`);
    }
  if (logMaxBytes > 0 && logMaxFiles > 0)
    for (const [logName, logFile] of [['CHAT_LOG_FILE', chatLogFile], ['REPORT_LOG_FILE', reportLogFile]]) {
      if (!logFile) continue;
      const target = canonicalPath(logFile);
      if (!target) continue;
      for (const [name, file] of fileEntries) {
        if (name === logName) continue;
        for (let k = 1; k <= logMaxFiles; k++)
          if (sameFile(file, `${target}.${k}`)) {
            errors.push(`${name} 指向 ${logName} 的轮换备份文件（.${k}），日志轮换会覆盖它，拒绝启动`);
            break;
          }
      }
    }
  if (!leaderboardFile && publicMode)
    warnings.push('⚠️ 公网模式未设置 LEADERBOARD_FILE：排行榜只存内存，服务器重启后财富/钓鱼/竞速榜全部清零');

  // ---- 心跳 / 举报限流 ----
  const heartbeatTimeoutMs = parseIntEnv(env, 'HEARTBEAT_TIMEOUT_MS', 30000, errors);
  const heartbeatSweepMs = parseIntEnv(env, 'HEARTBEAT_SWEEP_MS', 5000, errors);
  const reportGapMs = parseIntEnv(env, 'REPORT_GAP_MS', 30000, errors);
  // 上限 10 分钟：探针实证此前无上限，超时/巡检/探活设到 >2^31 时 Node
  // 定时器溢出回绕成 1ms（TimeoutOverflowWarning），巡检与探活变忙循环
  // 刷 CPU/帧。巡检与探活都必须小于超时，上限一并封住三者。
  if (heartbeatTimeoutMs < 1000 || heartbeatTimeoutMs > 600000)
    errors.push('HEARTBEAT_TIMEOUT_MS 必须在 1000-600000 之间');
  else if (heartbeatTimeoutMs > 120000)
    warnings.push('HEARTBEAT_TIMEOUT_MS 超过 120 秒：半开/僵尸连接会长时间占用玩家名额，确认这是有意为之');
  if (heartbeatSweepMs < 100 || heartbeatSweepMs >= heartbeatTimeoutMs)
    errors.push('HEARTBEAT_SWEEP_MS 必须 ≥100 且小于 HEARTBEAT_TIMEOUT_MS');
  if (reportGapMs < 0 || reportGapMs > 3600000)
    errors.push('REPORT_GAP_MS 必须在 0-3600000 之间（此前无上限，设成天文数字等于举报功能被静默关掉）');
  else if (reportGapMs > 300000)
    warnings.push('REPORT_GAP_MS 超过 5 分钟：同一玩家举报间隔很长，违规处置会变慢，确认这是有意为之');
  // ---- 已认证连接探活（2026-12-30 Muse施工，非Opus）----
  // 服务器周期发 WebSocket 帧层 ping（op9），浏览器协议栈自动回 pong（op10，
  // 页面 JS 不可见也不用处理，net.js 的应用层 ping 照旧）。任一入站帧（文本/
  // 帧 ping/帧 pong）都刷新存活时间：空闲玩家切后台被浏览器节流应用层 ping 时
  // 靠自动 pong 不误杀；不回 pong 但发应用消息的客户端同样不误杀（探活不是
  // 强制要求）；完全无入站帧的半开/僵尸连接仍在超时后回收。
  // 默认探活间隔 = min(10 秒, 超时/3)，与默认 30 秒超时配成每超时窗约 3 次探活，
  // 且旧配置只改超时也自动适配。显式设 HEARTBEAT_PING_MS=0 关闭探活（超时回收
  // 仍在）；设成 ≥ 超时等于探活来不及救空闲连接，拒绝启动防误配。
  let heartbeatPingMs;
  if (env.HEARTBEAT_PING_MS === undefined || env.HEARTBEAT_PING_MS === '')
    heartbeatPingMs = Math.max(100, Math.min(10000, Math.floor(heartbeatTimeoutMs / 3)));
  else {
    heartbeatPingMs = parseIntEnv(env, 'HEARTBEAT_PING_MS', 0, errors);
    if (heartbeatPingMs !== 0 && (heartbeatPingMs < 100 || heartbeatPingMs >= heartbeatTimeoutMs))
      errors.push('HEARTBEAT_PING_MS 必须为 0（关闭服务器探活）或 ≥100 且小于 HEARTBEAT_TIMEOUT_MS');
    else if (heartbeatPingMs > heartbeatTimeoutMs / 2)
      warnings.push('HEARTBEAT_PING_MS 超过超时的一半：空闲连接每超时窗只有一次探活机会，网络抖动时可能误杀切后台玩家');
  }

  // ---- 未认证连接硬化（2026-12-30 Muse施工，非Opus）----
  // hello 超时默认 10 秒：正常客户端 WS 连上立刻发 hello，10 秒足够慢网络；
  // 设 0/负数不等于关闭超时，一律报错（防误配成无限占用 socket）。
  const helloTimeoutMs = parseIntEnv(env, 'HELLO_TIMEOUT_MS', 10000, errors);
  if (helloTimeoutMs < 100 || helloTimeoutMs > 300000)
    errors.push('HELLO_TIMEOUT_MS 必须在 100-300000 之间（未认证连接不能无限占用，也不能短到误伤慢网络）');
  else if (helloTimeoutMs > 60000)
    warnings.push('HELLO_TIMEOUT_MS 超过 60 秒：未认证连接可长时间占用 socket，确认这是有意为之');
  // 同 IP 未认证并发上限默认 32：只数还没 hello 成功的连接，认证成功立刻释放，
  // 正常家庭多设备/联调远用不满；大 NAT（校园/运营商 CGNAT）同出口 IP 人多时可调高。
  const maxUnauthPerIp = parseIntEnv(env, 'MAX_UNAUTH_PER_IP', 32, errors);
  if (maxUnauthPerIp < 1 || maxUnauthPerIp > 10000)
    errors.push('MAX_UNAUTH_PER_IP 必须在 1-10000 之间');
  else if (maxUnauthPerIp > 256)
    warnings.push('MAX_UNAUTH_PER_IP 超过 256：同 IP 未认证上限基本失效，确认这是压测/联调配置而非公网配置');
  // 全服未认证总上限默认 1000：防分布式多 IP 各占少量未认证连接耗尽文件句柄；
  // 已认证玩家不受此限。压测 500 人同机加入时默认足够（loadtest 另设同 IP 上限）。
  const maxUnauthTotal = parseIntEnv(env, 'MAX_UNAUTH_TOTAL', 1000, errors);
  if (maxUnauthTotal < 1 || maxUnauthTotal > 100000)
    errors.push('MAX_UNAUTH_TOTAL 必须在 1-100000 之间');
  else if (maxUnauthTotal < maxUnauthPerIp)
    errors.push('MAX_UNAUTH_TOTAL 不能小于 MAX_UNAUTH_PER_IP（否则同 IP 上限永远达不到，配置自相矛盾）');
  // 反代后真实 IP：经 Caddy 反代时 remoteAddress 全是 127.0.0.1，不开 TRUST_PROXY
  // 则同 IP 上限/错码锁定变成全服共享，一个攻击者占满未认证名额即可堵死所有新玩家。
  // 只在确实位于可信反代之后（单跳，取 X-Forwarded-For 最后一项）时开启；
  // 端口直连公网时开启等于允许伪造 IP 绕过上限。
  const trustProxy = parseBool(env, 'TRUST_PROXY', warnings);
  if (trustProxy)
    warnings.push('TRUST_PROXY 已开启：按 X-Forwarded-For 最后一项识别玩家 IP，只适用于可信反代单跳之后；联机端口若可直连公网必须关掉并封端口');
  else if (publicMode)
    warnings.push('公网模式未开启 TRUST_PROXY：若经 Caddy 反代，所有玩家 IP 都会是 127.0.0.1，同 IP 未认证上限与错码锁定将变成全服共享，部署时请在 env 里设 TRUST_PROXY=1');

  // ---- 内测码猜测限流（2026-12-30 Muse施工，非Opus）----
  // 此前 server.mjs 有「同 IP 错 5 次锁 60 秒」的代码，但记录的 until 初值 0
  // 与当前 epoch 毫秒比较恒假、计数每次清零，锁定从未触发（探针实证连错 12 次
  // 仍可继续猜、正确码照常进入），等于无防爆破。现口径（见 server.mjs）：
  // 同 IP 在 AUTH_FAIL_WINDOW_MS 窗口内错满 AUTH_FAIL_MAX 次即锁定，锁定时长
  // 从 AUTH_LOCK_MS 起逐次翻倍、封顶 AUTH_LOCK_MAX_MS（指数退避）；锁定期内
  // hello 一律回 code=rate+retryAfterMs 且不延长锁定（防攻击者续锁误伤同 NAT
  // 的正常玩家）；正确码清零全部计数与退避等级；失败记录保留
  // AUTH_FAIL_MEMORY_MS 无活动后过期（退避等级随之重置）。设 0 不等于关闭，
  // 一律报错（防误配成无限猜测）。默认值即原宣称口径 5 次/60 秒窗/首锁 60 秒，
  // 只是此前从未生效；持续猜测者后续锁 2/4/8/15 分钟（封顶），每 IP 长期
  // 猜测速率压到约每小时 20 次量级（内测码本身仍须长随机，限流是第二道门）。
  const authFailMax = parseIntEnv(env, 'AUTH_FAIL_MAX', 5, errors);
  const authFailWindowMs = parseIntEnv(env, 'AUTH_FAIL_WINDOW_MS', 60000, errors);
  const authLockMs = parseIntEnv(env, 'AUTH_LOCK_MS', 60000, errors);
  const authLockMaxMs = parseIntEnv(env, 'AUTH_LOCK_MAX_MS', 900000, errors);
  const authFailMemoryMs = parseIntEnv(env, 'AUTH_FAIL_MEMORY_MS', 3600000, errors);
  if (authFailMax < 1 || authFailMax > 100)
    errors.push('AUTH_FAIL_MAX 必须在 1-100 之间（同 IP 窗口内错码锁定阈值，设 0 不等于关闭限流）');
  else if (authFailMax === 1)
    warnings.push('AUTH_FAIL_MAX=1：错一次即锁定，同 NAT 出口的正常玩家会被他人一次输错连带锁，确认这是有意为之');
  else if (authFailMax > 10)
    warnings.push('AUTH_FAIL_MAX 大于 10：单 IP 每窗口可猜次数偏多，防爆破效果打折，确认这是有意为之（测试配置除外）');
  if (authFailWindowMs < 100 || authFailWindowMs > 3600000)
    errors.push('AUTH_FAIL_WINDOW_MS 必须在 100-3600000 之间（错码计数窗口）');
  if (authLockMs < 100 || authLockMs > 86400000)
    errors.push('AUTH_LOCK_MS 必须在 100-86400000 之间（首次锁定时长，设 0 不等于关闭限流）');
  else if (authLockMs < 5000)
    warnings.push('AUTH_LOCK_MS 小于 5 秒：锁定转瞬即逝，防爆破效果有限，确认这是有意为之（测试配置除外）');
  if (authLockMaxMs < 100 || authLockMaxMs > 86400000)
    errors.push('AUTH_LOCK_MAX_MS 必须在 100-86400000 之间（指数退避封顶时长）');
  else if (authLockMaxMs < authLockMs)
    errors.push('AUTH_LOCK_MAX_MS 不能小于 AUTH_LOCK_MS（封顶低于首锁时长，配置自相矛盾）');
  else if (authLockMaxMs > 3600000)
    warnings.push('AUTH_LOCK_MAX_MS 超过 1 小时：同 NAT 出口的正常玩家可能被他人猜测连带长锁，确认这是有意为之');
  if (authFailMemoryMs < 100 || authFailMemoryMs > 604800000)
    errors.push('AUTH_FAIL_MEMORY_MS 必须在 100-604800000 之间（失败记录/退避等级保留时长）');
  else if (authFailMemoryMs < Math.max(authFailWindowMs, authLockMaxMs))
    errors.push('AUTH_FAIL_MEMORY_MS 不能小于计数窗口与锁定时长封顶（否则记录在锁定/窗口未结束时就过期、退避等级被提前重置）');

  // ---- Origin 白名单（2026-12-30 Muse施工，非Opus）----
  // 默认不设 = 不校验 Origin（兼容本地联调、未知页面域名、非浏览器客户端；
  // 内测码仍是加入门槛，Origin 本身不是身份认证）。设了才严格校验：握手 Origin
  // 必须与名单逐字一致（浏览器发的是序列化 origin，如 https://luoyang-ol.com，
  // 无尾斜杠/路径）。条目写错（带路径/查询、*、null、非 http/https）直接报错拒绝
  // 启动，防拼写错误时静默变成「以为限制了其实没限制」或全员连不上还查不出原因。
  const allowedOrigins = [];
  if (env.ALLOWED_ORIGINS !== undefined && String(env.ALLOWED_ORIGINS).trim() !== '') {
    for (const entry of String(env.ALLOWED_ORIGINS).split(',').map(x => x.trim()).filter(Boolean)) {
      let u = null; try { u = new URL(entry); } catch {}
      if (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.password ||
          u.search || u.hash || (u.pathname !== '/' && u.pathname !== ''))
        errors.push('ALLOWED_ORIGINS 条目必须是纯 origin（形如 https://luoyang-ol.com，无路径/查询/通配符）');
      else if (!allowedOrigins.includes(u.origin)) allowedOrigins.push(u.origin); // 规范化：去尾斜杠/默认端口、主机小写
    }
    if (!allowedOrigins.length && !errors.some(e => /ALLOWED_ORIGINS/.test(e)))
      errors.push('ALLOWED_ORIGINS 已设置但没有有效条目（全是逗号/空白）：要么填游戏页面 origin，要么整行删掉表示不校验');
  }
  if (publicMode && !allowedOrigins.length)
    warnings.push('公网模式未设置 ALLOWED_ORIGINS：任何网页来源都能发起联机握手（仍需内测码才能加入）。建议设为游戏页面 origin（如 https://luoyang-ol.com），多个逗号分隔');

  // ---- 慢消费者背压（2026-12-30 Muse施工，非Opus）----
  // 连上后不读数据的已认证客户端（暂停读/网络卡死但仍发 ping 保活）会让服务器
  // 出站队列无界堆积：原实现只有 10Hz states 与帧 ping 查 writableLength，
  // 聊天/系统广播/join/leave/私聊走 send() 无上限（探针实测队列线性增长不回落）。
  // 两级口径：软上限以上丢弃可丢弃消息（states/聊天/系统广播/帧 ping，丢了不
  // 破坏状态一致性）；必须送达消息（welcome/join/leave/私聊/ack/error/pong）
  // 永不静默丢弃，但队列超硬上限即断开该慢消费者释放名额——客户端已有自动
  // 重连，welcome 重同步比静默丢 join/leave 留下幽灵/缺失玩家干净。
  // 默认软 256KiB 沿用原 states 跳帧口径；硬 1MiB = 软的 4 倍，且大于最大合法
  // 单帧量级（管理员查举报 ack 最坏约 210KB、welcome 约 45KB、states 约 18.5KB），
  // 正常读数据的玩家队列恒近 0 不受影响。内存上界 = 在线人数 × 硬上限
  // （500 人全慢最坏约 500MiB 队列；调大硬上限前先算这笔账）。
  const outboundSoftBytes = parseIntEnv(env, 'OUTBOUND_SOFT_BYTES', 262144, errors);
  const outboundHardBytes = parseIntEnv(env, 'OUTBOUND_HARD_BYTES', 1048576, errors);
  if (outboundSoftBytes < 1024 || outboundSoftBytes > 67108864)
    errors.push('OUTBOUND_SOFT_BYTES 必须在 1024-67108864 之间');
  if (outboundHardBytes < 4096 || outboundHardBytes > 67108864)
    errors.push('OUTBOUND_HARD_BYTES 必须在 4096-67108864 之间');
  if (outboundHardBytes <= outboundSoftBytes)
    errors.push('OUTBOUND_HARD_BYTES 必须大于 OUTBOUND_SOFT_BYTES（硬上限不高于软上限时可丢弃消息还没开始丢就断人，配置自相矛盾）');
  else {
    if (outboundSoftBytes < 16384)
      warnings.push('OUTBOUND_SOFT_BYTES 小于 16KiB：500 人聚集 states 单帧约 18.5KB，聊天稍有积压就开始丢，确认这是有意为之（测试配置除外）');
    if (outboundHardBytes < 262144) {
      if (publicMode) errors.push('公网模式 OUTBOUND_HARD_BYTES 至少 262144：小于最大合法单帧量级（管理员查举报 ack 约 210KB）会误断正常慢网玩家');
      else warnings.push('OUTBOUND_HARD_BYTES 小于 256KiB：小于最大合法单帧量级（管理员查举报 ack 约 210KB），仅适合测试');
    }
    if (outboundHardBytes > 4194304)
      warnings.push('OUTBOUND_HARD_BYTES 超过 4MiB：全员慢消费者时队列内存上界 = 在线人数 × 硬上限（500 人即 2GiB 以上），确认服务器内存够');
  }

  // ---- 聊天/私聊令牌桶限频（2026-12-30 Muse施工，非Opus）----
  // 原实现：全局与私聊共用写死 800ms 间隔、超限静默丢弃。探针实证：正常连发
  // 两三句短话第二句起被吞且无提示；私聊被全局发言连带堵；每 850ms 一条可
  // 无限持续（75 条/分全服广播）刷屏不止；断线重连即重置。
  // 现全局/私聊分开令牌桶：允许短时连发（burst），持续速率由回充间隔压住。
  // 全局默认 burst 3、每 2 秒回充 1（持续 30 条/分，全服广播从严）；
  // 私聊默认 burst 5、每 1 秒回充 1（持续 60 条/分，只达一人可稍宽）。
  // 超限丢弃该条并回 sys 提示（提示本身限频，不断线）；桶按昵称保存，
  // 重连同名不重置。设 burst=1 且回充 800 可近似旧口径，但不建议。
  const chatBurst = parseIntEnv(env, 'CHAT_BURST', 3, errors);
  const chatRefillMs = parseIntEnv(env, 'CHAT_REFILL_MS', 2000, errors);
  const pmBurst = parseIntEnv(env, 'PM_BURST', 5, errors);
  const pmRefillMs = parseIntEnv(env, 'PM_REFILL_MS', 1000, errors);
  if (chatBurst < 1 || chatBurst > 20) errors.push('CHAT_BURST 必须在 1-20 之间');
  if (pmBurst < 1 || pmBurst > 50) errors.push('PM_BURST 必须在 1-50 之间');
  if (chatRefillMs < 100 || chatRefillMs > 60000) errors.push('CHAT_REFILL_MS 必须在 100-60000 之间');
  if (pmRefillMs < 100 || pmRefillMs > 60000) errors.push('PM_REFILL_MS 必须在 100-60000 之间');
  if (chatRefillMs >= 100 && chatRefillMs < 800)
    warnings.push('CHAT_REFILL_MS 小于 800：全局聊天持续速率高于旧 800ms 间隔口径（>75 条/分/人），刷屏风险上升，确认这是有意为之');
  if (chatBurst > 10)
    warnings.push('CHAT_BURST 大于 10：单人可瞬间连发十余条全服广播，确认这是有意为之（测试配置除外）');
  if (pmRefillMs >= 100 && pmRefillMs < 500)
    warnings.push('PM_REFILL_MS 小于 500：私聊持续速率超过 120 条/分/人，骚扰刷屏风险上升，确认这是有意为之');

  // ---- 入站字节预算 / 成功进入限频 / HTTP 入站超时（2026-12-30 Muse施工，非Opus）----
  // 此前入站只有单帧/重组 4096B 上限与 300 帧/秒帧数上限，没有字节速率上限：
  // 探针实证已认证连接以 290 帧/秒 × 4096B 持续灌入约 1.1MB/s 不断线
  // （500 人同灌即约 550MB/s 入站，远超单服带宽）。合法客户端 pos 10Hz
  // 每帧约 70B（约 700B/s）加偶发聊天，入站字节令牌桶默认突发 64KiB、
  // 回充 16KiB/s（持续约合法量 20 倍）足够宽松；超限回 close 1008 断该
  // 连接（客户端退避重连），不影响他人。突发下限 8192 保证至少容纳两条
  // 最大合法帧，不会把正常大消息误判成洪水。
  const inboundBurstBytes = parseIntEnv(env, 'INBOUND_BURST_BYTES', 65536, errors);
  const inboundRefillBytesPerSec = parseIntEnv(env, 'INBOUND_REFILL_BYTES_PER_SEC', 16384, errors);
  if (inboundBurstBytes < 8192 || inboundBurstBytes > 1048576)
    errors.push('INBOUND_BURST_BYTES 必须在 8192-1048576 之间（单连接入站字节突发预算，至少容纳两条最大合法帧）');
  if (inboundRefillBytesPerSec < 1024 || inboundRefillBytesPerSec > 1048576)
    errors.push('INBOUND_REFILL_BYTES_PER_SEC 必须在 1024-1048576 之间（单连接入站字节持续速率）');
  else if (inboundRefillBytesPerSec > 262144)
    warnings.push('INBOUND_REFILL_BYTES_PER_SEC 大于 256KiB/s：单连接入站洪水基本不限，500 人同灌可打满服务器带宽，确认这是有意为之');
  // 成功进入（hello 认证成功）同 IP 限频：探针实证单 IP 顺序 hello/断开
  // 循环可达约 164 次/秒，每次触发全服 sys 进出广播 + 附近 join/leave，
  // 5 个旁观者人均被灌约 32KB/s，500 人在线时放大为约 7MB/s 出站。
  // 错码猜测已有 AUTH_FAIL 限流，这里只限成功进入：默认同 IP 突发 60 次、
  // 每秒回充 1 次（持续 60 次/分），同 NAT 家庭/教室批量进入与断线重连
  // 不受影响；超限回 code=busy+retryAfterMs（客户端已有慢退避自动重试）。
  // 压测同机 500 人加入须调高 JOIN_RATE_BURST（loadtest 已设）。
  const joinRateBurst = parseIntEnv(env, 'JOIN_RATE_BURST', 60, errors);
  const joinRateRefillMs = parseIntEnv(env, 'JOIN_RATE_REFILL_MS', 1000, errors);
  if (joinRateBurst < 1 || joinRateBurst > 10000)
    errors.push('JOIN_RATE_BURST 必须在 1-10000 之间（同 IP 成功进入突发次数，设 0 不等于关闭限频）');
  else if (joinRateBurst > 600)
    warnings.push('JOIN_RATE_BURST 大于 600：同 IP 进出 churn 放大基本不限，确认这是压测/联调配置而非公网配置');
  if (joinRateRefillMs < 10 || joinRateRefillMs > 600000)
    errors.push('JOIN_RATE_REFILL_MS 必须在 10-600000 之间（同 IP 成功进入令牌回充间隔）');
  // HTTP 入站（/healthz、/health、/admin/status 与握手前连接）：此前用 Node
  // 默认 headersTimeout 60 秒且连接数无上限，探针实证 300 条半截请求头可
  // 长期持有不释放（慢速连接耗尽文件句柄，且不计入未认证上限）。默认请求头
  // 须在 10 秒内到齐（反代/健康检查都是整包发送）；总连接数上限由服务器按
  // MAX_PLAYERS+MAX_UNAUTH_TOTAL+256 推导，不另设旋钮防配置自相矛盾。
  const httpHeadersTimeoutMs = parseIntEnv(env, 'HTTP_HEADERS_TIMEOUT_MS', 10000, errors);
  if (httpHeadersTimeoutMs < 1000 || httpHeadersTimeoutMs > 120000)
    errors.push('HTTP_HEADERS_TIMEOUT_MS 必须在 1000-120000 之间（HTTP 请求头到齐超时，防慢速连接长期占句柄）');
  else if (httpHeadersTimeoutMs > 30000)
    warnings.push('HTTP_HEADERS_TIMEOUT_MS 超过 30 秒：慢速半截请求头可长时间占用连接，确认这是有意为之');

  return {
    config: {
      deployMode, publicMode, port, host, maxPlayers,
      betaCodes, openAccess, adminToken, sensitiveMode,
      chatLogFile, reportLogFile, logMaxBytes, logMaxFiles,
      stateFile, stateRetentionDays, leaderboardFile,
      heartbeatTimeoutMs, heartbeatSweepMs, heartbeatPingMs, reportGapMs,
      helloTimeoutMs, maxUnauthPerIp, maxUnauthTotal, trustProxy, allowedOrigins,
      authFailMax, authFailWindowMs, authLockMs, authLockMaxMs, authFailMemoryMs,
      outboundSoftBytes, outboundHardBytes,
      chatBurst, chatRefillMs, pmBurst, pmRefillMs,
      inboundBurstBytes, inboundRefillBytesPerSec,
      joinRateBurst, joinRateRefillMs, httpHeadersTimeoutMs,
      version: SERVER_VERSION,
    },
    warnings, errors,
  };
}
