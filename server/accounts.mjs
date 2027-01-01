// 联机账号层：注册、登录、UID、凭证、落盘。不碰网络，也不管好友怎么加（那在 friends.mjs）。
// 分层：server.mjs（协议、会话）→ friends.mjs（关系）→ 本文件的 Accounts（账号记录）→ Store（存哪儿）。
//
// 一条账号记录（schemaVersion 1）：
//   {uid, name, nameKey, createdAt, lastSeen, friends[], pendingIn[], pendingOut[], blocked[], pw?}，中间四项都是 uid。
// UID 是公开的（要报给朋友），所以登录另要凭证：HMAC-SHA256(密钥, uid + nameKey)，只存玩家本机，
// 服务器不存凭证，拿密钥重算核对。文件丢了但密钥还在（IDENTITY_SECRET），凭证照样能证明「这个 UID 是我的」，按原 UID 补档。
// pw 是换设备登录用的密码，可有可无，只存加盐的 scrypt 结果，没有这个字段就是没设过。它没让 schemaVersion 升版：
// 旧文件照读；万一退回旧版服务器，账号和好友都在，只是旧版不认 pw、下次写盘就丢掉，密码得重设。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PROTO = 2;          // 1=只有名字的老客户端（访客）；2=账号登录
export const SCHEMA_VERSION = 1; // 改记录结构时加一，并在 FileStore.load 里把旧版转成新版
export const UID_CHARS = '23456789ACDEFGHJKMNPQRTVWXY'; // 0O 1IL 2Z 5S 8B UV 这几组最多留一个，免得看混、听混
const UID_RE = new RegExp(`^LY-[${UID_CHARS}]{6}$`);
export const ACCOUNT_LIMITS = {
  accounts: 20000,                    // 满了不收新人，不挤掉老账号
  nameBurst: 40, nameRefillMs: 5000,  // 注册限流，按 IP
  holdMs: 30 * 60e3,                  // 注册了却一直没进城：过时放出名字，UID 作废不再发
  retired: 100000,
  // 密码试错限流，三层都过才去算哈希。登录成功退还次数；一对一那层最紧，账号那层最松，免得别人乱试把真主人锁在门外
  pwPair: [5, 60e3], pwIp: [20, 15e3], pwUid: [30, 60e3], // [连试几次, 之后多久恢复一次]：同 IP 同账号 / 同 IP / 同账号
  hashing: 16,                        // 同时排队算哈希的上限，超了请人过会儿再来
};
export const PW_MIN = 6, PW_MAX = 64;
export const ERROR_TEXT = {
  pw_short: `密码至少 ${PW_MIN} 位`, pw_long: `密码最多 ${PW_MAX} 位`, pw_weak: '这个密码太好猜了，换一个吧', pw_old: '旧密码不对',
  pw_rate: '试得太多了，歇一会儿再来', pw_busy: '这会儿人多，过几秒再试',
  login_bad: '账号或密码不对。没设过密码的账号，要先在原来的设备上设一个',
  name_empty: '名字不能空着', name_long: '名字最多 16 个字', name_word: '这个名字里有不让用的词，换一个吧',
  name_reserved: '这个名字不能用，换一个吧', name_taken: '这个名字有人用了，换一个吧', name_rate: '起名太频繁，等一会儿再试',
  accounts_full: '账号满了，等一会儿再试', bad_account: '账号对不上，重新建一个吧', need_account: '还没有账号，先取个名字',
  bad_proto: '这个页面太旧了，刷新一下再进', replaced: '你在别处上线了，这边先断开',
};

export const isUid = v => typeof v === 'string' && UID_RE.test(v);
// 玩家手打的 UID：大小写、空格、全角、漏掉横杠都认；不像 UID 返回空串
export function parseUid(text) {
  if (typeof text !== 'string' || text.length > 40) return '';
  const uid = text.normalize('NFKC').toUpperCase().replace(/[\s\-_—–]/g, '').replace(/^LY/, 'LY-');
  return isUid(uid) ? uid : '';
}
const randomUid = () => 'LY-' + Array.from({ length: 6 }, () => UID_CHARS[crypto.randomInt(UID_CHARS.length)]).join('');

// 令牌桶：take 成功返回 0，超限返回还要等多少毫秒
export class Buckets {
  constructor(now) { this.now = now; this.map = new Map(); }
  take(key, burst, refillMs) {
    const now = this.now();
    let b = this.map.get(key);
    if (!b) {
      if (this.map.size >= 10000) this.map.delete(this.map.keys().next().value);
      this.map.set(key, b = { n: burst, at: now });
    }
    b.n = Math.min(burst, b.n + Math.max(0, now - b.at) / refillMs); b.at = now;
    if (b.n >= 1) { b.n--; return 0; }
    return Math.ceil((1 - b.n) * refillMs);
  }
  back(key, burst) { const b = this.map.get(key); if (b) b.n = Math.min(burst, b.n + 1); } // 退还一次
}

// ---- 密码 ---- 存成一行：scrypt$N$r$p$盐$结果。参数跟着走，以后调高了老密码照样能验
const PW_COST = { N: 16384, r: 8, p: 5 }; // 每次占 16 MB 内存，在线程池里算，不卡主循环
const pwText = v => typeof v === 'string' && v.length <= 256 ? v.normalize('NFKC') : ''; // 全角半角算同一个密码：手机和电脑输入法不一样
const PW_COMMON = new Set(['123456', '1234567', '12345678', '123456789', '1234567890', '654321', '123123', '123321', 'abc123', 'abcdef', 'qwerty', 'password', 'passwd', 'iloveyou', 'luoyang']);
export function pwProblem(raw, account) { // 合格返回空串，不合格返回错误码
  if (typeof raw === 'string' && raw.length > 256) return 'pw_long';
  const s = pwText(raw), n = [...s].length, low = s.toLowerCase();
  if (n < PW_MIN) return 'pw_short';
  if (n > PW_MAX) return 'pw_long';
  if (!s.trim() || new Set(low).size < 2 || PW_COMMON.has(low) || account && (parseUid(s) || parseUid('LY-' + s)) === account.uid) return 'pw_weak';
  return '';
}
const scrypt = (s, salt, { N, r, p }) => new Promise((ok, no) => crypto.scrypt(s, salt, 32, { N, r, p, maxmem: 256 * N * r }, (e, k) => e ? no(e) : ok(k)));
function pwParse(line) { // 不像样的返回 null
  const m = typeof line === 'string' && /^scrypt\$(\d{4,6})\$(\d{1,2})\$(\d{1,2})\$([\w-]{22})\$([\w-]{43})$/.exec(line); if (!m) return null;
  const [N, r, p] = m.slice(1, 4).map(Number);
  return N >= 1024 && N <= 131072 && (N & (N - 1)) === 0 && r >= 1 && r <= 16 && p >= 1 && p <= 16 ? { N, r, p, salt: Buffer.from(m[4], 'base64url'), hash: Buffer.from(m[5], 'base64url') } : null;
}
async function pwHash(raw, cost) {
  const salt = crypto.randomBytes(16), k = await scrypt(pwText(raw), salt, cost);
  return `scrypt$${cost.N}$${cost.r}$${cost.p}$${salt.toString('base64url')}$${k.toString('base64url')}`;
}
// 没有这个账号、账号没设密码，也照样算一遍再说不对：光看快慢分不出差在哪儿
async function pwCheck(raw, line, cost) {
  const q = pwParse(line) || { ...cost, salt: Buffer.alloc(16), hash: null }, k = await scrypt(pwText(raw), q.salt, q);
  return !!q.hash && crypto.timingSafeEqual(k, q.hash);
}

// ---- 存储 ----
// 换数据库就照这五个方法另写一个类，Accounts 不用动：
//   load() → {accounts, retired} 或 null；save(快照, 变动的 uid[]) → Promise<成否>；saveSync(快照) → 成否（停机用）；
//   loadKey() → 密钥或空串；saveKey(密钥)
export class MemoryStore {
  load() { return null; }
  async save() { return true; }
  saveSync() { return true; }
  loadKey() { return ''; }
  saveKey() {}
}
export class FileStore {
  constructor(file, log = console) {
    this.file = path.resolve(file); this.log = log; this.blocked = false; this.seq = 0; this.done = 0; this.errAt = 0;
    try { this.file = fs.realpathSync(this.file); } catch {} // 软链写到真文件，不把链接换掉
    this.dir = path.dirname(this.file); this.keyFile = path.join(this.dir, 'identity.key');
  }
  load() {
    let raw;
    try { raw = fs.readFileSync(this.file, 'utf8'); }
    catch (e) {
      if (e.code !== 'ENOENT') { this.blocked = true; this.log.error(`[accounts] 账号文件读不了 code=${e.code}：先不写它，本次账号只在内存里`); }
      return null;
    }
    if (!raw.trim()) return null;
    let data; try { data = JSON.parse(raw); } catch { return this.setAside('JSON 损坏'); }
    if (data?.schemaVersion !== SCHEMA_VERSION || !Array.isArray(data.accounts)) return this.setAside('版本或结构不对');
    return { accounts: data.accounts, retired: Array.isArray(data.retired) ? data.retired : [] };
  }
  // 坏文件改名留底，不覆盖；改不动名就本次不写盘
  setAside(why) {
    try { fs.renameSync(this.file, this.#aside('corrupt')); this.log.warn(`[accounts] 账号文件${why}，已改名留底（.corrupt-），从空名册开始`); }
    catch { this.blocked = true; this.log.error(`[accounts] 账号文件${why}，又改不了名：为免盖掉它，本次账号只在内存里`); }
    return null;
  }
  backup(why) { // 只坏了几条：好的照用，原件抄一份
    try { fs.copyFileSync(this.file, this.#aside('partial')); this.log.warn(`[accounts] ${why}，原件抄了一份（.partial-）`); }
    catch { this.blocked = true; this.log.error(`[accounts] ${why}，原件又抄不了：本次账号只在内存里`); }
  }
  #aside(kind) { return `${this.file}.${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`; }
  #ready() { // 目录是自己建的就顺手放个 .gitignore：名册和密钥不该跟着代码进仓库
    if (fs.existsSync(this.dir)) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(this.dir, '.gitignore'), '*\n');
  }
  #tmp() { return path.join(this.dir, `.${path.basename(this.file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`); }
  #failed(e) {
    if (Date.now() - this.errAt >= 60000) { this.errAt = Date.now(); this.log.error(`[accounts] 账号落盘失败 code=${e?.code || 'unknown'}，稍后再试`); }
    return false;
  }
  async save(snapshot) {
    if (this.blocked) return false;
    const seq = ++this.seq, tmp = this.#tmp(); let f;
    try {
      this.#ready();
      f = await fs.promises.open(tmp, 'wx', 0o600); await f.writeFile(JSON.stringify(snapshot)); await f.sync(); await f.close(); f = null;
      if (seq < this.done) { fs.unlinkSync(tmp); return true; } // 停机那次同步写抢先落了更新的一份
      fs.renameSync(tmp, this.file); this.done = seq; return true;
    } catch (e) {
      try { await f?.close(); } catch {} try { fs.unlinkSync(tmp); } catch {}
      return this.#failed(e);
    }
  }
  saveSync(snapshot) {
    if (this.blocked) return false;
    const seq = ++this.seq, tmp = this.#tmp();
    try {
      this.#ready();
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(snapshot)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.file); this.done = seq; return true;
    } catch (e) { try { fs.unlinkSync(tmp); } catch {} return this.#failed(e); }
  }
  loadKey() { try { const k = fs.readFileSync(this.keyFile, 'utf8').trim(); return k.length >= 32 ? k : ''; } catch { return ''; } }
  saveKey(key) {
    if (this.blocked) return;
    try { this.#ready(); fs.writeFileSync(this.keyFile, key + '\n', { mode: 0o600, flag: 'wx' }); } catch (e) { this.#failed(e); }
  }
}
// 存哪儿：ACCOUNTS_FILE（写 off 就只放内存）> DATA_DIR/accounts.json > 服务器目录下 data/accounts.json
export function openStore(env, home, log = console) {
  const file = String(env.ACCOUNTS_FILE || '').trim();
  if (file.toLowerCase() === 'off') return new MemoryStore();
  return new FileStore(file || path.join(String(env.DATA_DIR || '').trim() || path.join(home, 'data'), 'accounts.json'), log);
}

// ---- 名册 ----
const LISTS = ['friends', 'pendingIn', 'pendingOut', 'blocked'];
export class Accounts {
  // checkName(原文) → {name} 或 {code}：清洗、敏感词、保留名归服务器管；nameBusy(nameKey)：访客正用着这个名字
  constructor({ nameKey, checkName = name => ({ name }), nameBusy = () => false, store = new MemoryStore(), secret = '',
    now = Date.now, limits = {}, saveMs = 1000, log = console, pwCost = PW_COST }) {
    Object.assign(this, { nameKey, checkName, nameBusy, store, now, saveMs, log, pwCost });
    this.tries = new Buckets(now); this.hashing = 0;
    this.limits = { ...ACCOUNT_LIMITS, ...limits };
    this.byUid = new Map(); this.byName = new Map(); this.retired = new Set();
    this.buckets = new Buckets(now);
    this.dirty = new Set(); this.timer = null; this.saving = false;
    this.stats = { loaded: 0, dropped: 0, saves: 0, saveErrors: 0 };
    // 第一把用来签，后面的只用来认：先没设 IDENTITY_SECRET、后来补上，老玩家的凭证照样有效，登录时换成新的
    this.keys = [secret, store.loadKey()].filter(Boolean);
    if (!this.keys.length) this.keys = [this.freshKey = crypto.randomBytes(32).toString('base64url')];
    this.#load();
  }
  get size() { return this.byUid.size; }
  get(uid) { return this.byUid.get(uid); }
  named(name) { return this.#holder(this.nameKey(name)); }
  find(text) { // UID、名字、只报后六位都找得到
    if (typeof text !== 'string') return undefined;
    const q = text.trim().slice(0, 40);
    return this.get(parseUid(q)) || this.named(q.normalize('NFKC')) || this.get(parseUid('LY-' + q));
  }

  // ---- 注册与登录 ----
  register(raw, ip = '') {
    const c = this.checkName(raw); if (c.code) return { ok: false, code: c.code };
    const wait = this.buckets.take(ip, this.limits.nameBurst, this.limits.nameRefillMs);
    if (wait) return { ok: false, code: 'name_rate', retryAfterMs: wait };
    const nameKey = this.nameKey(c.name);
    if (this.#holder(nameKey) || this.nameBusy(nameKey)) return { ok: false, code: 'name_taken' };
    if (!this.#room()) return { ok: false, code: 'accounts_full' };
    let uid; do uid = randomUid(); while (this.byUid.has(uid) || this.retired.has(uid));
    if (this.freshKey) { this.store.saveKey(this.freshKey); this.freshKey = ''; } // 密钥先落盘，再发头一张凭证
    const account = this.#add(uid, c.name, nameKey);
    return { ok: true, account, key: this.#sign(uid, nameKey) };
  }
  abandon(a) { if (!a.lastSeen && this.byUid.get(a.uid) === a) this.#drop(a); } // 刚建好就没人要了：没进过城的才能放
  // 回 {ok, account, key?}：key 只在要换新凭证时有。lost = 名册里没这个 UID、凭证也认不出（文件和密钥都丢了）
  login({ uid, key, name }) {
    const known = this.byUid.get(uid);
    if (known) {
      const by = this.#signedBy(uid, known.nameKey, key);
      return by < 0 ? { ok: false, code: 'bad_account' } : { ok: true, account: known, ...(by ? { key: this.#sign(uid, known.nameKey) } : {}) };
    }
    const c = this.checkName(name); if (c.code) return { ok: false, code: c.code };
    const nameKey = this.nameKey(c.name), by = isUid(uid) ? this.#signedBy(uid, nameKey, key) : -1;
    if (by < 0) return { ok: false, code: 'lost' };
    if (this.#holder(nameKey)) return { ok: false, code: 'name_taken' };
    if (!this.#room()) return { ok: false, code: 'accounts_full' };
    this.retired.delete(uid);
    return { ok: true, account: this.#add(uid, c.name, nameKey), ...(by ? { key: this.#sign(uid, nameKey) } : {}) };
  }
  // 换设备：UID 或名字加密码 → 这个账号和它的凭证。没这人、没设密码、密码错，回的是同一句话
  async loginPassword({ who, pw, ip = '' }) {
    const a = this.find(who), id = a ? a.uid : 'x:' + (typeof who === 'string' ? this.nameKey(who.trim().slice(0, 40).normalize('NFKC')) : '');
    const r = await this.#try(id, ip, () => pwCheck(pw, a?.pw, this.pwCost));
    if (r.code) return { ok: false, ...r };
    if (!r.pass || this.byUid.get(a.uid) !== a) return { ok: false, code: 'login_bad' };
    return { ok: true, account: a, key: this.#sign(a.uid, a.nameKey) };
  }
  // 设密码、改密码。设过的要先对上旧密码；人已经凭凭证登录着，所以能说清是旧密码不对
  async setPassword(a, pw, old, ip = '') {
    const why = pwProblem(pw, a); if (why) return { ok: false, code: why };
    if (a.pw) {
      const was = a.pw, r = await this.#try(a.uid, ip, () => pwCheck(old, was, this.pwCost));
      if (r.code) return { ok: false, ...r };
      if (!r.pass || a.pw !== was) return { ok: false, code: 'pw_old' };
    }
    const was = a.pw, line = await this.#queue(() => pwHash(pw, this.pwCost));
    if (!line) return { ok: false, code: 'pw_busy' };
    if (a.pw !== was || this.byUid.get(a.uid) !== a) return { ok: false, code: 'pw_busy' }; // 算的工夫里别处先改了
    a.pw = line; this.touch(a);
    return { ok: true };
  }
  async #queue(job) { // 排不上返回 null
    if (this.hashing >= this.limits.hashing) return null;
    this.hashing++; try { return await job(); } finally { this.hashing--; }
  }
  async #try(id, ip, check) { // 先扣次数再算，并发着试也绕不过去；对了就退还
    const rows = [['p', ip + '|' + id, this.limits.pwPair], ['i', ip, this.limits.pwIp], ['u', id, this.limits.pwUid]].map(([k, key, lim]) => [k + '|' + key, ...lim]);
    let wait = 0; const took = [];
    for (const row of rows) { wait = this.tries.take(...row); if (wait) break; took.push(row); }
    const undo = () => { for (const [key, burst] of took) this.tries.back(key, burst); };
    if (wait) { undo(); return { code: 'pw_rate', retryAfterMs: wait }; }
    const pass = await this.#queue(check);
    if (pass === null) { undo(); return { code: 'pw_busy' }; }
    if (pass) undo();
    return { pass };
  }

  // ---- 落盘 ---- 改了记录就 touch；攒 saveMs 一起写，写失败过几秒再试
  touch(...accounts) {
    for (const a of accounts) this.dirty.add(a.uid);
    this.#arm(this.saveMs);
  }
  #arm(ms) {
    if (this.timer || this.saving) return;
    this.timer = setTimeout(() => { this.timer = null; this.#save(); }, ms); this.timer.unref?.();
  }
  async #save() {
    const changed = [...this.dirty]; if (!changed.length) return;
    this.dirty.clear(); this.saving = true;
    const ok = await this.store.save(this.snapshot(), changed);
    this.saving = false; ok ? this.stats.saves++ : this.stats.saveErrors++;
    if (!ok) for (const uid of changed) this.dirty.add(uid);
    if (this.dirty.size) this.#arm(ok ? this.saveMs : 5000);
  }
  flush() { // 停机时当场写完；写盘途中来的也重写一份，免得留下旧的
    if (!this.dirty.size && !this.saving) return true;
    clearTimeout(this.timer); this.timer = null;
    const ok = this.store.saveSync(this.snapshot()); if (ok) { this.dirty.clear(); this.stats.saves++; } else this.stats.saveErrors++;
    return ok;
  }
  snapshot() {
    return { schemaVersion: SCHEMA_VERSION, savedAt: this.now(), retired: [...this.retired],
      accounts: [...this.byUid.values()].map(a => ({ ...a, ...Object.fromEntries(LISTS.map(k => [k, [...a[k]]])) })) };
  }
  #load() {
    const data = this.store.load(); if (!data) return;
    let bad = 0;
    for (const r of data.accounts) {
      const text = v => typeof v === 'string' && v.length > 0 && v.length <= 32;
      if (!r || !isUid(r.uid) || !text(r.name) || !text(r.nameKey) || !Number.isFinite(r.createdAt) || !Number.isFinite(r.lastSeen) ||
          this.byUid.has(r.uid) || this.byName.has(r.nameKey)) { bad++; continue; }
      const a = { uid: r.uid, name: r.name, nameKey: r.nameKey, createdAt: r.createdAt, lastSeen: r.lastSeen };
      for (const k of LISTS) a[k] = new Set((Array.isArray(r[k]) ? r[k] : []).filter(isUid));
      if (r.pw !== undefined) pwParse(r.pw) ? a.pw = r.pw : bad++; // 密码那行坏了就当没设过，账号照留
      this.byUid.set(a.uid, a); this.byName.set(a.nameKey, a.uid);
    }
    for (const uid of data.retired) if (isUid(uid) && !this.byUid.has(uid)) this.retired.add(uid);
    for (const a of this.byUid.values()) // 关系两头都有才算数：手改过、坏过的文件也不会出现单边好友
      for (const [mine, theirs] of [['friends', 'friends'], ['pendingIn', 'pendingOut'], ['pendingOut', 'pendingIn']])
        for (const uid of a[mine]) if (uid === a.uid || !this.byUid.get(uid)?.[theirs].has(a.uid)) { a[mine].delete(uid); bad++; }
    this.stats.loaded = this.size; this.stats.dropped = bad;
    if (bad) this.store.backup?.(`账号文件里有 ${bad} 处不对，已跳过`);
  }

  // ---- 内部 ----
  #add(uid, name, nameKey) {
    const a = { uid, name, nameKey, createdAt: this.now(), lastSeen: 0 };
    for (const k of LISTS) a[k] = new Set();
    this.byUid.set(uid, a); this.byName.set(nameKey, uid); this.touch(a);
    return a;
  }
  #stale(a) { return !a.lastSeen && this.now() - a.createdAt >= this.limits.holdMs; }
  #holder(nameKey) { // 名字现在归谁；注册了却过时没进城的顺手放掉
    const a = this.byUid.get(this.byName.get(nameKey));
    if (a && this.#stale(a)) { this.#drop(a); return undefined; }
    return a;
  }
  #room() {
    if (this.size < this.limits.accounts) return true;
    for (const a of this.byUid.values()) if (this.#stale(a)) this.#drop(a);
    return this.size < this.limits.accounts;
  }
  #drop(a) {
    this.byUid.delete(a.uid); this.byName.delete(a.nameKey);
    for (const uid of [...a.pendingIn, ...a.pendingOut]) {
      const b = this.byUid.get(uid); if (b) { b.pendingIn.delete(a.uid); b.pendingOut.delete(a.uid); }
    }
    this.retired.add(a.uid); if (this.retired.size > this.limits.retired) this.retired.delete(this.retired.values().next().value);
    this.touch(a);
  }
  #sign(uid, nameKey, secret = this.keys[0]) { return crypto.createHmac('sha256', secret).update(uid + '\n' + nameKey).digest('base64url'); }
  #signedBy(uid, nameKey, key) { // 是第几把密钥签的；都不是返回 -1
    if (typeof key !== 'string') return -1;
    const got = Buffer.from(key);
    return this.keys.findIndex(k => { const want = Buffer.from(this.#sign(uid, nameKey, k)); return want.length === got.length && crypto.timingSafeEqual(want, got); });
  }
}
